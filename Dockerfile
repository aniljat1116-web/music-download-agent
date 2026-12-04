FROM node:22-bookworm-slim

# Install ffmpeg, Python 3 (for yt-dlp + EJS solver), dumb-init, and CA certs
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-venv \
    dumb-init \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install latest yt-dlp[default] inside a dedicated virtualenv owned by node
# so startup/scheduled pip upgrades work without root privileges
RUN python3 -m venv /opt/yt-dlp-venv \
    && /opt/yt-dlp-venv/bin/pip install --no-cache-dir --upgrade pip "yt-dlp[default]" \
    && chown -R node:node /opt/yt-dlp-venv

ENV PATH="/opt/yt-dlp-venv/bin:${PATH}" \
    YTDLP_PIP_BIN=/opt/yt-dlp-venv/bin/pip \
    NODE_ENV=production \
    PORT=5000 \
    HOST=0.0.0.0

WORKDIR /app

# Install production Node dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy backend application code
COPY server ./server
RUN chown -R node:node /app

USER node

EXPOSE 5000

ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "server/index.js"]
