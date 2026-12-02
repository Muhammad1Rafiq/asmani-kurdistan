# Build context: the project root (see docker-compose.yml).

# 1) the game page (embeds the plane; no secrets)
FROM python:3.13-slim AS page
WORKDIR /b
COPY tools/build.py tools/build.py
COPY src/template.html src/template.html
COPY assets/plane/Cesium_Air.glb assets/plane/Cesium_Air.glb
COPY assets/logo/ assets/logo/
RUN python tools/build.py --out /b/index.html

# 2) server dependencies (build tools only here, in case better-sqlite3 has no prebuilt binary)
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

# 3) runtime
FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=3000 GAME_HTML=/app/public/index.html FONTS_DIR=/app/public/fonts ICONS_DIR=/app/public/icons DB_PATH=/data/asman.db BACKUP_DIR=/data/backups
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY server/geo ./geo
COPY server/admin ./admin
COPY --from=page /b/index.html ./public/index.html
# optional licensed font files (the folder may hold only its README; the page then uses Noto Sans Arabic)
COPY assets/fonts/arkan/ ./public/fonts/
COPY assets/icons/*.png ./public/icons/
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
