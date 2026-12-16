# 证据地图（evidence-map）

> 用途：把全国大学生职业规划大赛成长赛道「后端开发工程师」岗位要求，逐条对应到本项目中的代码、命令、日志与可截图材料。
> 生成/核对日期：2026-12-15。所有状态只有四种：**已实测**（本机脚本真实跑出数据）、**部分实测**（降级/边界已测，成功路径未测）、**未实测**（缺环境，仅给出命令）、**待人工**（需本人提供真实账号/证书/截图）。

## 1. 一页看懂：岗位要求 → 证据 → 状态

| # | 岗位要求 | 对应实现（文件） | 复现命令 | 产出证据 | 建议截图 | 状态 |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | 数据库表设计 | `server/schema.sql`（`works` / `posts` / `debug_logs` 三表 + 三个索引） | `npm run init-db` | `evidence/architecture.md` §3、`evidence/verification.md` #1 | 终端建表输出、`portfolio.sqlite` 表结构 | 已实测 |
| 2 | 种子数据与初始化脚本 | `server/seed-data.js`、`server/db.js`、`scripts/init-db.js` | `npm run init-db` | `/api/health` 返回 `works=32, posts=32` | 初始化 JSON 输出 | 已实测 |
| 3 | 大数据量测试数据生成 | `scripts/init-test-data.js`（works 10000 行 + posts 2000 行合成数据） | `npm run init-test-data` | `evidence/bench-query.md` §1 | 终端输出（行数、库大小 2.32 MB） | 已实测 |
| 4 | 索引与查询优化意识 | `server/schema.sql` 的 `idx_works_created_at`、`idx_posts_published_at` | `npm run bench:query` | `evidence/bench-query.md`：works 中位 1.142 → 0.119 ms（-89.6%，约 9.6×）；posts 0.320 → 0.131 ms（-59.1%）；COUNT 对照 0.883 → 0.904 ms（**差异不显著**，如实记录） | 压测表、`EXPLAIN QUERY PLAN` 对比 | 已实测 |
| 5 | REST API 设计 | `server/app.js` 五个端点：`GET /api/health`、`GET /api/works`、`GET /api/posts`、`POST /api/ai/debug`、`GET /api/debug/logs` | `npm start` + `curl` | `evidence/api.md`、`evidence/verification.md` | `curl` 返回的 JSON | 已实测 |
| 6 | 参数校验与统一错误处理 | `server/lib/validation.js`（`parseLimit` 1–100、`parseFilterText`、`escapeLike`、`validateDebugPayload`）、`server/app.js` 错误中间件（400/403/404/413/500） | `npm run verify`、`npm test` | `evidence/verification.md` #3/#7/#8/#9/#16；9 个单元测试通过 | 400 / 404 响应 | 已实测 |
| 7 | 日志与可观测性 | `server/logger.js`（JSONL 写 `server/logs/app.log`）、请求 ID 中间件（`req_` + 12 位 hex） | `npm start` 后发请求，`tail -f server/logs/app.log` | `server/logs/app.log` 的 `event:"request"` 行；`evidence/incident-ollama-timeout.md` §4.2 | 日志片段截图 | 已实测 |
| 8 | CORS 与安全边界 | `server/lib/cors.js`、`server/config.js`（`ALLOWED_ORIGIN` 白名单）、静态托管白名单（不暴露 `server/`、`.env`、数据库） | `npm run verify` #10/#11/#15 | `evidence/verification.md`：白名单放行、非白名单 403、`/server/data/portfolio.sqlite` 返回 404 | 403 响应、数据库 404 响应 | 已实测 |
| 9 | 敏感信息脱敏 | `server/lib/validation.js` 的 `redactSensitive` / `sanitizeExcerpt`（邮箱、手机号、Bearer、`sk-`/`ghp_` 等） | `npm run verify` #6 | `evidence/verification.md` 中 `prompt_excerpt` 显示 `[邮箱已脱敏] / [手机号已脱敏]` | `debug/logs` 脱敏输出 | 已实测 |
| 10 | 外部服务超时与降级 | `server/lib/ollama.js`：`AbortController`，`OLLAMA_TIMEOUT_MS=5000`、`OLLAMA_HEALTH_TIMEOUT_MS=1200`；404/503/504 结构化错误 | `npm run incident` | `evidence/incident-ollama-timeout.md`：修复前 8039 ms 仍 pending；修复后挂起 504 / 5032.8 ms（`OLLAMA_TIMEOUT`，`debug_logs.status=timeout`，`latency_ms=5008`）；端口不可达 503 / 25.5 ms（`OLLAMA_UNAVAILABLE`） | 故障复盘页、504 JSON、`debug_logs` 记录 | 部分实测（降级路径已测，真实模型成功路径未测） |
| 11 | 接口压测 | `scripts/bench-api.js`（并发 10、预热 20、正式 300 次/接口） | 先 `npm start`，再 `npm run bench:api` | `evidence/bench-api.md`：`/api/works?tech=Node&limit=20` QPS 1175.1 / P95 10.27 ms / 错误率 0%；`/api/health` QPS 579.6 / P95 18.757 ms / 错误率 0%（仅本机回环，**不代表生产高并发**） | 压测终端输出 | 已实测（本地边界） |
| 12 | 前端与后端联调 | `assets/js/config.js`（`apiBase`/`backend`）、`assets/js/ai-debug.js`（优先同源 `/api/ai/debug`，loading、request_id、结构化降级、回退本地直连） | `npm start` 后打开 `http://localhost:3000/?debug=1` | README §零.3、`evidence/api.md` | AI 面板 loading 与降级提示（请求 ID） | 待人工截图（代码已实现） |
| 13 | 静态站点不被破坏 | `server/app.js` 静态白名单与 `404.html`；纯静态打开仍可浏览 | `npm run verify` #12–#14；直接打开 `index.html` | `evidence/verification.md`：#12 首页 200、#13 CSS 200、#14 文章页 200 | 首页/作品/文章页 | 已实测 |
| 14 | 容器化 | `Dockerfile`（多阶段 `node:22-bookworm-slim`）、`docker-compose.yml`、`.dockerignore` | `docker build -t zhiyuan-portfolio .`、`docker compose up --build -d` | `evidence/deployment.md` §3 | Docker 构建/运行截图 | **未实测（本机无 Docker）** |
| 15 | 线上部署方案 | `evidence/deployment.md` §4（Render / Railway / Fly.io）、GitHub Pages 纯静态降级 §5 | 按文档操作 | `evidence/deployment.md` | 线上地址与 `/api/health` 截图 | **未实测（需账号/域名）** |
| 16 | 技术写作与作品呈现 | 4 篇新文章 `posts/2026-12-*.html`；`writing.html` 列表；`works.html` 新作品卡 | 打开 `writing.html`、`works.html` 逐篇点击 | 4 篇文章 + `evidence/screenshots/README.md` | 文章页、作品卡截图 | 已生成（文章页可打开已静态校验，截图待人工） |
| 17 | 真实竞赛/实践背书 | 传智杯省赛优秀奖、院职规赛三等奖 | — | 仅人工材料，不在代码/种子数据中编造 | 证书照片 | **待人工提供** |

## 2. 证据文件与脚本对应关系

| 证据文件 | 生成方式 | 是否脚本自动写入 | 备注 |
| --- | --- | --- | --- |
| `evidence/verification.md` | `npm run verify`（`scripts/verify.js`） | 是 | 16 项检查，最近一次 16/16 通过 |
| `evidence/bench-query.md` | `npm run bench:query` | 是 | 预热 3 + 正式 30 次；写入原始 30 个样本 |
| `evidence/bench-api.md` | `npm run bench:api` | 是 | 预热 20 + 正式 300 次/接口，并发 10 |
| `evidence/incident-ollama-timeout.md` | `npm run incident` | 是 | 自动启黑洞端口与隔离数据库 |
| `evidence/architecture.md` | 手写 | 否 | 架构图、请求链路、表结构、降级边界 |
| `evidence/api.md` | 手写 | 否 | 接口、示例、错误码、CORS、静态边界 |
| `evidence/deployment.md` | 手写 | 否 | 环境变量、本地/Docker/云平台步骤 |
| `evidence/evidence-map.md` | 手写（本文） | 否 | 岗位要求 → 证据映射 |
| `evidence/screenshots/README.md` | 手写 | 否 | 人工截图清单与命名规范 |

## 3. 一次跑完全部可复现证据

```bash
npm install
npm test                 # 9/9 单元测试
npm start                # 终端 A：启动 http://localhost:3000（保持运行）
# 终端 B：
npm run verify           # -> evidence/verification.md
npm run bench:query      # -> evidence/bench-query.md
npm run bench:api        # -> evidence/bench-api.md（依赖终端 A 的服务）
npm run incident         # -> evidence/incident-ollama-timeout.md（脚本自带临时服务）
```

说明：`npm run incident` 使用独立端口与临时数据库，不影响正在运行的 3000 端口服务与 `portfolio.sqlite`；`npm run bench:query` 只读写 `server/data/bench-query.sqlite`。

## 4. 实测数据速查（均来自 `evidence/` 中脚本输出）

| 指标 | 数值 | 来源 |
| --- | --- | --- |
| 单元测试 | 9 / 9 通过 | `npm test` |
| 验收检查 | 16 / 16 通过 | `evidence/verification.md` |
| works 索引中位耗时 | 1.142 ms → 0.119 ms（-89.6%，约 9.6×） | `evidence/bench-query.md` |
| posts 索引中位耗时 | 0.320 ms → 0.131 ms（-59.1%，约 2.44×） | `evidence/bench-query.md` |
| works COUNT 对照 | 0.883 ms → 0.904 ms（+2.4%，差异不显著） | `evidence/bench-query.md` |
| `/api/works` 压测 | QPS 1175.1，P95 10.27 ms，错误率 0% | `evidence/bench-api.md` |
| `/api/health` 压测 | QPS 579.6，P95 18.757 ms，错误率 0% | `evidence/bench-api.md` |
| 无超时直连黑洞 | 8039 ms 观察窗口结束仍 pending | `evidence/incident-ollama-timeout.md` |
| 修复后挂起场景 | HTTP 504 / `OLLAMA_TIMEOUT` / 5032.8 ms / `debug_logs.status=timeout`、`latency_ms=5008` | 同上 |
| 修复后端口不可达 | HTTP 503 / `OLLAMA_UNAVAILABLE` / 25.5 ms | 同上 |
| 本机环境 | Node v22.23.4、npm 10.9.9、Express 4.22.3、SQLite 3.53.4（`node:sqlite`） | `evidence/bench-query.md`、README |
| 未实测项 | Docker 构建/运行、Render/Railway/Fly.io 线上部署、真实 Ollama 成功回复 | README、`evidence/deployment.md` |

## 5. 不能写的表述（边界提醒）

- 不写“高并发”“支持万级并发”“生产可用”：压测仅为本机回环、单进程、并发 10，见 `evidence/bench-api.md` §4。
- 不写“已上线 / 已部署 Docker”：本机无 Docker、无云账号，仅提供可执行步骤。
- 不写“已接入大模型并跑通视觉调试”：本机 Ollama 未启动，只实测了不可达/超时降级；成功回复路径待人工拉取模型后补测。
- 不写“索引让 LIKE 变快”：提升来自 `ORDER BY created_at DESC LIMIT 20` 可沿索引提前终止；COUNT 对照无提升，见 `evidence/bench-query.md` §4。
- 奖项只写已确认的“传智杯省赛优秀奖、院职规赛三等奖”，并配合证书人工材料；不新增未获得奖项。

## 6. 人工补充清单（与 README §零.6、`evidence/screenshots/README.md` 一致）

1. 证书：传智杯省赛优秀奖、院职规赛三等奖（照片/扫描件）。
2. 真实 GitHub 仓库地址、真实邮箱、微信号（替换页面占位并去掉 `data-placeholder`）。
3. 线上部署结果（GitHub Pages / Render / Railway / Fly.io 任一）与截图；未部署前不写“已上线”。
4. 在已安装 Docker 的机器上执行构建与 `docker compose up` 并截图；当前标注未实测。
5. 启动真实 Ollama 并拉取 `llava`（或 `moondream`）后，补 `curl POST /api/ai/debug` 成功返回与 `/?debug=1` 面板截图；当前只实测降级路径。
6. 浏览器截图：首页、作品页新卡片、文章列表与 4 篇新文章、AI 面板加载/降级提示、`/api/health` JSON、压测与日志输出（命名规范见 `evidence/screenshots/README.md`）。
