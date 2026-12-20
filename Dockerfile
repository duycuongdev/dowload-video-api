FROM node:20-slim

# Install Python3 (required by yt-dlp) and ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ca-certificates \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY server/ ./server/

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV MAX_CONCURRENT_MERGES=1

EXPOSE 3001

CMD ["node", "server.js"]
