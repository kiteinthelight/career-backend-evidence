# 部署说明（本地 / Docker / 云平台 / GitHub Pages）

> **2026-12-16 更新：** 本机已安装 Docker Desktop 29.10.2，并实测通过 `docker compose up -d --build` 启动 MySQL 8 + Redis 7 + API 三容器（均 healthy）。最新部署步骤与证据见 `evidence/evidence-checklist-2026-12-16.md`、`evidence/mysql-redis-backend.md`；下文为第一阶段 SQLite 单服务的部署记录。

> 日期：2026-12-15。**已实测**：本地 `npm install`、`npm start`、`npm test`、`npm run verify`、`npm run bench:query`、`npm run bench:api`、`npm run incident`。
> **未实测**：`docker build`、`docker compose up`、Render / Railway / Fly.io 线上部署（本机没有 Docker，也没有云平台账号/域名）。下列命令与步骤为可执行方案，执行前请逐项核对平台当前文档。

## 1. 环境变量

复制 `.env.example` 为 `.env` 后按需修改（`.env` 已在 `.gitignore` 与 `.dockerignore` 中，不要提交）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口；Render/Railway/Fly 通常会自动注入 `PORT` |
| `DB_PATH` | `server/data/portfolio.sqlite` | SQLite 文件路径；相对路径按项目根目录解析 |
| `LOG_DIR` | `server/logs` | 访问/错误日志目录，文件名固定 `app.log` |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama 地址；容器内访问宿主机用 `http://host.docker.internal:11434` |
| `OLLAMA_MODEL` | `llava` | 请求未指定 `model` 时的默认模型 |
| `OLLAMA_TIMEOUT_MS` | `5000` | `/api/ai/debug` 代理 `/api/chat` 的总超时 |
| `OLLAMA_HEALTH_TIMEOUT_MS` | `1200` | `/api/health` 探测 `/api/tags` 的超时 |
| `ALLOWED_ORIGIN` | 本地 3000/5500/8080 + `null` | CORS 白名单，逗号分隔；线上需加入前端站点来源 |
| `BODY_LIMIT` | `4mb` | JSON 请求体上限（截图 base64 需要空间） |

## 2. 本地运行（已实测）

```bash
npm install
npm start
# 另开终端
curl http://localhost:3000/api/health
curl "http://localhost:3000/api/works?tech=Node&limit=3"
npm run verify
```

本机实测结果（2026-12-15）：

- `npm install` 完成（Node v22.23.4 / npm 10.9.9），依赖为 express 4.22.3、dotenv 16.6.1；`better-sqlite3` 安装因原生构建/预编译下载卡住，已从依赖移除，`server/db.js` 使用 Node 22 内置 `node:sqlite`（SQLite 3.53.4）并保留优先加载 better-sqlite3 的适配逻辑。
- `npm start` 启动 `http://localhost:3000`，`/api/health` 返回 200、`db.status="ok"`、`driver="node:sqlite"`、`works=32`、`posts=32`；Ollama 未启动时 `status="degraded"`、`ollama.error_code="ECONNREFUSED"`。
- `npm run verify` 16/16 通过；`npm test` 9/9 通过（详见 `evidence/verification.md`）。
- 浏览器访问 `http://localhost:3000` 由 Express 托管原静态站点；直接打开 `index.html` 仍可纯静态浏览。

查看日志：

```bash
# macOS / Linux / Git Bash
tail -f server/logs/app.log
# Windows PowerShell
Get-Content server\logs\app.log -Wait -Tail 50
```

## 3. Docker 运行（本机未实测，需人工执行）

### 3.1 前置检查

```bash
docker --version
docker compose version
```

本机执行结果为 `docker: command not found`，因此以下步骤全部标记 **未实测**。

### 3.2 直接构建与运行

```bash
docker build -t zhiyuan-portfolio .
docker run --rm -p 3000:3000 \
  -e OLLAMA_HOST=http://host.docker.internal:11434 \
  -v "$(pwd)/server/data:/app/server/data" \
  -v "$(pwd)/server/logs:/app/server/logs" \
  --add-host=host.docker.internal:host-gateway \
  zhiyuan-portfolio
# 另开终端
curl http://localhost:3000/api/health
```

Windows PowerShell 中挂载路径可写成 `-v "${PWD}/server/data:/app/server/data"`（Git Bash 用 `$(pwd)`；cmd 用 `%cd%`）。

### 3.3 docker compose

```bash
docker compose up --build -d
docker compose ps
curl http://localhost:3000/api/health
docker compose logs -f --tail=100
# 宿主机上查看挂载出来的日志
tail -f server/logs/app.log
```

`docker-compose.yml` 已配置：

- 构建上下文 `.`，Dockerfile 为根目录 `Dockerfile`（多阶段：deps 安装生产依赖，runtime 只复制 `server/ scripts/ assets/ posts/ evidence/` 与 6 个 HTML）；
- `./server/data` → `/app/server/data`，`./server/logs` → `/app/server/logs`；
- `OLLAMA_HOST` 默认 `http://host.docker.internal:11434`，并添加 `host.docker.internal:host-gateway`；
- 容器内 `PORT=3000`，宿主机映射 `${PORT:-3000}:3000`；
- 镜像内置 `HEALTHCHECK` 调用 `fetch('http://127.0.0.1:3000/api/health')`。

### 3.4 预期结果与可能需要修正的点

预期：`docker compose ps` 显示容器 `Up (healthy)`；`curl` 返回与本地一致的 JSON；`server/logs/app.log` 在宿主机生成并持续追加。

未实测前提下，以下点需要在有 Docker 的机器上确认：

1. 基础镜像 `node:22-bookworm-slim` 可拉取；Node 22 内置 `node:sqlite` 在容器内可用（本地 Node v22.23.4 可用；若镜像内 Node 22 版本低于 22.5 会失败，需要升级基础镜像标签）。
2. Windows 上 bind mount 目录的写权限；容器以 `node` 用户运行，Linux 宿主机目录需要可写（可先 `mkdir -p server/data server/logs` 并确认权限）。
3. 若把 `better-sqlite3` 加回 `package.json`，`npm ci` 可能需要 python/make/g++ 构建工具，需改为多阶段构建或使用带构建工具的镜像；当前 lockfile 无原生依赖，`npm ci --omit=dev` 不涉及编译。
4. `Dockerfile` 中 `COPY evidence ./evidence` 要求构建时 `evidence/` 目录存在（仓库已包含）。

## 4. 云平台部署步骤（均未实测）

以下平台都能运行 Dockerfile，但 **SQLite 是本地文件数据库**：如果平台文件系统是临时的，容器重启后数据会丢失（启动时会重新建表并写入 32+32 条种子数据，`debug_logs` 会清空）。需要持久化时必须挂载持久磁盘/Volume 到 `/app/server/data`。

### 4.1 Render（Web Service + Docker）

1. 把仓库推到 GitHub。
2. Render 控制台 → **New → Web Service** → 连接仓库。
3. Runtime 选 **Docker**；Dockerfile Path 填 `./Dockerfile`；Health Check Path 填 `/api/health`。
4. 环境变量：`DB_PATH=/app/server/data/portfolio.sqlite`、`LOG_DIR=/app/server/logs`、`OLLAMA_HOST=<你的 Ollama 公网地址或留默认>`、`OLLAMA_MODEL=llava`、`ALLOWED_ORIGIN=https://<你的用户名>.github.io`（`PORT` 由 Render 注入，不要写死）。
5. 需要保留 SQLite 与日志：添加 Disk 挂载到 `/app/server/data`（日志可选 `/app/server/logs`）；免费实例通常没有持久磁盘，请以 Render 当前计费说明为准。
6. 部署后执行：`curl https://<service>.onrender.com/api/health`；把该地址填入 `assets/js/config.js` 的 `apiBase`，把前端来源加入 `ALLOWED_ORIGIN`。

### 4.2 Railway

```bash
npm i -g @railway/cli
railway login
railway init
railway up
```

1. 在 Railway 项目里添加 Volume，Mount Path 填 `/app/server/data`（可选再加 `/app/server/logs`）。
2. Variables 里设置 `DB_PATH=/app/server/data/portfolio.sqlite`、`LOG_DIR=/app/server/logs`、`OLLAMA_HOST=...`、`ALLOWED_ORIGIN=...`；`PORT` 使用平台注入值。
3. Settings → Networking → Generate Domain；访问 `https://<domain>/api/health`。
4. 日志：`railway logs` 或控制台 Deployments 查看。

### 4.3 Fly.io

```bash
fly auth login
fly launch          # 识别根目录 Dockerfile，生成 fly.toml（按提示确认）
fly volumes create portfolio_data --size 1
```

在生成的 `fly.toml` 中确认（示例，按实际 app 名修改）：

```toml
[env]
  DB_PATH = "/app/server/data/portfolio.sqlite"
  LOG_DIR = "/app/server/logs"
  OLLAMA_HOST = "http://127.0.0.1:11434"
  ALLOWED_ORIGIN = "https://yourname.github.io"

[[mounts]]
  source = "portfolio_data"
  destination = "/app/server/data"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 0

[[http_service.checks]]
  interval = "30s"
  timeout = "3s"
  grace_period = "10s"
  method = "GET"
  path = "/api/health"
```

```bash
fly deploy
fly logs
curl https://<app>.fly.dev/api/health
```

> 注意：Fly.io 里 `OLLAMA_HOST=http://127.0.0.1:11434` 指向的是 Fly 机器自身，不会自动连到你本机 Ollama。没有公网可访问的 Ollama 时，保留默认地址即可，`/api/health` 会显示 `degraded`，`/api/ai/debug` 返回结构化 503，其余接口正常；不要为了“看起来成功”而把 Ollama 地址写成不存在的假服务。

## 5. GitHub Pages 纯静态模式（原部署方式保持可用）

- 纯静态站点不需要 Node、不需要数据库。把仓库推送到 GitHub，Settings → Pages → Deploy from a branch → `main` / `(root)`。
- `.nojekyll` 保留；`assets/`、`posts/`、`evidence/` 都是相对路径，子目录部署（`https://<user>.github.io/<repo>/`）也能访问。
- GitHub Pages 不会执行 `server/`、`scripts/` 或 `npm start`；`/api/*` 请求会 404，前端 `ai-debug.js` 会自动回退到本机 Ollama 直连，并显示「后端代理不可用」。
- 如果希望 Pages 上的 AI 面板调用独立后端：在 `assets/js/config.js` 填远程 `apiBase`（HTTPS），并在后端把 `https://<user>.github.io` 加入 `ALLOWED_ORIGIN`。
- 不要把 `.env`、`server/data/*.sqlite`、`server/logs/*.log` 提交到仓库。

## 6. 部署验收清单

- [ ] `npm test` 全通过；`npm run verify` 16/16 通过。
- [ ] `curl -s http://localhost:3000/api/health` 返回 JSON，`db.status="ok"`。
- [ ] `curl -s "http://localhost:3000/api/works?tech=Node"` 返回匹配数据；`/api/posts?tag=后端` 返回文章。
- [ ] Ollama 未启动时 `POST /api/ai/debug` 5 秒内返回结构化 503/504，且 `GET /api/debug/logs` 有对应 `request_id`。
- [ ] 直接双击 `index.html` 仍可浏览静态页面。
- [ ] （有 Docker 时）`docker build` 成功、`docker compose up -d` 后容器 healthy、挂载目录出现数据库与 `app.log`。
- [ ] （线上）实际域名可访问、`/api/health` 返回 200、`ALLOWED_ORIGIN` 与 `config.js apiBase` 一致。
- [ ] 人工截图已补：见 `evidence/screenshots/README.md`。
