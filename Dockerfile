# 多阶段构建：deps 只装生产依赖，runtime 只复制站点与后端运行所需文件。

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/server/data/portfolio.sqlite \
    LOG_DIR=/app/server/logs
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY server ./server
COPY mysql-api ./mysql-api
COPY scripts ./scripts
COPY assets ./assets
COPY posts ./posts
COPY evidence ./evidence
COPY index.html about.html skills.html works.html writing.html 404.html ./

RUN mkdir -p /app/server/data /app/server/logs /app/mysql-api/logs \
    && chown -R node:node /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/server.js"]
