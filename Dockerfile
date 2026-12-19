FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    chromium \
    fonts-liberation \
    fonts-dejavu-core \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev

# Clona el repo local/open-source de HyperFrames en /opt/hyperframes
RUN git clone --depth 1 https://github.com/heygen-com/hyperframes.git /opt/hyperframes || true

COPY . .
RUN mkdir -p /data/renders /data/projects

EXPOSE 3000
CMD ["npm", "start"]