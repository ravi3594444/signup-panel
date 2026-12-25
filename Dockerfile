FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=7860 \
    DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Chromium + OS libraries for the stealth browser worker (generic sites + fallback).
RUN npx playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright

COPY . .

# Hugging Face Spaces runs containers as uid 1000 — keep the JSON store writable.
RUN mkdir -p /data && chown -R 1000:1000 /data

EXPOSE 7860
CMD ["node", "server.js"]
