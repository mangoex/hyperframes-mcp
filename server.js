import express from "express";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const RENDERS_DIR = "/data/renders";
const PROJECTS_DIR = "/data/projects";
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
fs.mkdirSync(RENDERS_DIR, { recursive: true });
fs.mkdirSync(PROJECTS_DIR, { recursive: true });

const jobs = new Map();

function buildFileUrl(fileName) {
  const relative = `/renders/${fileName}`;
  return PUBLIC_URL ? `${PUBLIC_URL}${relative}` : relative;
}

function runCommand(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, env: process.env });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited with ${code}: ${stderr || stdout}`));
    });
    proc.on("error", reject);
  });
}

const server = new McpServer({
  name: "HyperFramesMCP",
  version: "1.2.0",
});

server.tool(
  "hyperframes_health",
  "Verifica que el servidor HyperFrames MCP, FFmpeg y Chromium estén listos.",
  {},
  async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: "ok",
          version: "1.2.0",
          node_version: process.version,
          chrome_available: fs.existsSync(process.env.CHROME_PATH || "/usr/bin/chromium"),
          hyperframes_repo: fs.existsSync("/opt/hyperframes"),
          public_url: PUBLIC_URL || null,
          active_jobs: [...jobs.values()].filter((j) => j.status === "processing").length,
        }),
      },
    ],
  })
);

server.tool(
  "hyperframes_list_renders",
  "Lista los videos renderizados en /data/renders con su URL de descarga.",
  {},
  async () => {
    const files = fs.readdirSync(RENDERS_DIR).filter((f) => !f.startsWith("."));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            files,
            urls: files.map((f) => buildFileUrl(f)),
          }),
        },
      ],
    };
  }
);

server.tool(
  "hyperframes_job_status",
  "Consulta el estado de un renderizado en segundo plano por job_id.",
  {
    job_id: z.string().describe("ID devuelto por hyperframes_render"),
  },
  async ({ job_id }) => {
    const job = jobs.get(job_id);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(job || { status: "not_found", job_id }),
        },
      ],
    };
  }
);

server.tool(
  "hyperframes_render",
  "Renderiza en segundo plano un video con HyperFrames local en el VPS (sin límite mensual) y mezcla audio_url con FFmpeg si se proporciona.",
  {
    output_name: z.string().describe("Nombre del archivo sin extensión, ej. bots2me_reel_01"),
    project_dir: z.string().optional().describe("Subcarpeta en /data/projects si ya existe un proyecto"),
    composition_html: z.string().optional().describe("HTML/CSS/JS de la composición si se envía al vuelo"),
    duration_seconds: z.number().min(5).max(120).optional().default(30),
    audio_url: z.string().optional().default("").describe("URL pública del MP3 de voz para mezclar con FFmpeg"),
  },
  async ({ output_name, project_dir, composition_html, duration_seconds, audio_url }) => {
    const safeName = output_name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const fileName = `${safeName}.mp4`;
    const rawFileName = `${safeName}_raw.mp4`;
    const fileUrl = buildFileUrl(fileName);
    const rawOutput = path.join(RENDERS_DIR, rawFileName);
    const finalOutput = path.join(RENDERS_DIR, fileName);
    const jobId = `hf_${safeName}_${Date.now()}`;

    const workDir = path.join(PROJECTS_DIR, project_dir || safeName);
    fs.mkdirSync(workDir, { recursive: true });
    if (composition_html) {
      fs.writeFileSync(path.join(workDir, "index.html"), composition_html, "utf8");
    }

    jobs.set(jobId, {
      job_id: jobId,
      file: fileName,
      url: fileUrl,
      status: "processing",
      has_audio: Boolean(audio_url),
      started_at: new Date().toISOString(),
    });

    (async () => {
      try {
        // 1. Render con HyperFrames CLI usando --end en lugar de --duration
        await runCommand(
          "npx",
          [
            "--yes",
            "hyperframes",
            "render",
            "--output", rawOutput,
            "--end", String(duration_seconds),
          ],
          workDir
        );

        // 2. Si hay audio_url, mezcla el MP3 con FFmpeg en el archivo final
        if (audio_url) {
          await runCommand(
            "ffmpeg",
            [
              "-y",
              "-i", rawOutput,
              "-i", audio_url,
              "-c:v", "copy",
              "-c:a", "aac",
              "-shortest",
              finalOutput,
            ],
            workDir
          );
          if (fs.existsSync(rawOutput)) fs.unlinkSync(rawOutput);
        } else {
          fs.renameSync(rawOutput, finalOutput);
        }

        jobs.set(jobId, {
          ...jobs.get(jobId),
          status: "completed",
          path: finalOutput,
          url: fileUrl,
          finished_at: new Date().toISOString(),
        });
      } catch (err) {
        console.error("HyperFrames render error:", err);
        jobs.set(jobId, {
          ...jobs.get(jobId),
          status: "failed",
          error: String(err),
          work_dir: workDir,
          finished_at: new Date().toISOString(),
        });
      }
    })();

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "processing",
            job_id: jobId,
            file: fileName,
            url: fileUrl,
            message: "Render iniciado en HyperFramesMCP v1.2. Usa hyperframes_job_status o hyperframes_list_renders para verificar.",
          }),
        },
      ],
    };
  }
);

const app = express();
app.use(express.json({ limit: "20mb" }));
app.use("/renders", express.static(RENDERS_DIR));

app.post("/mcp", async (req, res) => {
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) res.status(500).json({ error: String(err) });
  }
});

app.get("/health", (_req, res) => res.json({ ok: true }));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, "0.0.0.0", () => {
  console.log(`HyperFramesMCP v1.2 escuchando en http://0.0.0.0:${PORT}/mcp`);
});