# 架构说明：静态站点 + 可选后端 + SQLite + Ollama

> 生成日期：2026-12-15。本文描述的是仓库当前真实实现；实际驱动为 Node 22 内置 `node:sqlite`（原因见 `README.md` 与 `server/db.js` 适配层），Docker 与真实 Ollama 成功路径未实测，已在文中标注。

## 1. 总体架构

```mermaid
flowchart LR
    U[浏览器<br/>静态页面 / AI 调试面板] -->|HTTP :3000| E[Express 应用<br/>server/app.js]
    U -.->|直接打开 file:// 或 GitHub Pages<br/>无 /api 时| S[静态 HTML / CSS / JS<br/>assets / posts / evidence]
    subgraph E[Express 单进程 :3000]
      M[中间件<br/>request_id / 访问日志 / CORS / JSON 解析]
      R1[GET /api/health]
      R2[GET /api/works]
      R3[GET /api/posts]
      R4[POST /api/ai/debug]
      R5[GET /api/debug/logs]
      ST[静态托管白名单<br/>assets / posts / evidence / 6 个页面]
      EH[统一错误处理<br/>400 / 403 / 404 / 413 / 500]
      M --> R1 & R2 & R3 & R4 & R5 & ST
      R2 & R3 & R5 & EH --> DB[(SQLite<br/>server/data/portfolio.sqlite)]
      R1 --> DB
    end
    R4 -->|POST /api/chat<br/>AbortController 5000ms| O[Ollama<br/>默认 127.0.0.1:11434]
    R1 -.->|GET /api/tags<br/>1200ms| O
    O -->|成功 reply| R4
    O -.->|超时 / 不可达 / 模型错误| R4
    R4 -->|写 debug_logs + app.log| DB
    E --> L[server/logs/app.log<br/>JSONL 访问与错误日志]
    R5 -.->|脱敏后的 prompt 摘要| U
    R4 -.->|结构化 503/504 + request_id| U
```

关键点：

- **同一进程两种角色**：`server/app.js` 既提供 `/api/*`，又只按白名单托管原静态站点；静态页面没有改成 SPA，也没有构建步骤。
- **后端可选**：直接打开 `file://`、`python -m http.server` 或 GitHub Pages 时，页面不依赖后端；`assets/js/ai-debug.js` 在 `/api/ai/debug` 不可用时回退本地 Ollama 直连，并显示明确的降级说明。
- **不暴露源码与数据**：没有 `express.static(项目根目录)`，`server/`、`scripts/`、`.env`、SQLite 文件不在静态白名单中；实测 `GET /server/data/portfolio.sqlite` 返回 404。

## 2. 请求链路

### 2.1 普通静态页面

```text
浏览器 GET /
  -> server/app.js 请求 ID + 计时中间件
  -> CORS（无 Origin 则跳过）
  -> API 路由不匹配
  -> 静态白名单：GET / -> sendFile(index.html)
  -> res.finish 触发访问日志（request_id, method, path, status, duration_ms）
  -> server/logs/app.log
```

### 2.2 作品 / 文章查询

```text
GET /api/works?tech=Node&limit=20
  -> 参数校验（tech 长度/控制字符；limit 为 1..100 的整数）
  -> 转义 LIKE 通配符（% _ \）
  -> SQLite:
       SELECT ... FROM works
       WHERE tech_stack LIKE '%Node%' ESCAPE '\'
       ORDER BY created_at DESC, id DESC
       LIMIT 20
  -> 索引 idx_works_created_at 可用于 ORDER BY + LIMIT 提前终止
  -> JSON: { ok: true, request_id, data: [...], meta: { count, limit, tech } }
```

### 2.3 AI 调试代理（成功与降级）

```text
面板 POST /api/ai/debug { prompt, model?, context?, images?, temperature? }
  -> 校验 prompt 非空且 <= 4000 字符；model 名称正则；images 最多 2 张且 base64 合法
  -> 写 debug_logs？成功后写 / 失败也写（validation_error / timeout / upstream_error）
  -> AbortController(5000ms) 请求 OLLAMA_HOST/api/chat
      ├─ 成功：提取 message.content -> debug_logs(status=success) + app.log -> 200 { data.reply }
      ├─ 超时：504 { error.code: "OLLAMA_TIMEOUT" } -> debug_logs(status=timeout)
      ├─ 连接失败：503 { error.code: "OLLAMA_UNAVAILABLE" } -> debug_logs(status=upstream_error)
      └─ 上游 404/400/5xx：502 { OLLAMA_MODEL_NOT_FOUND / OLLAMA_BAD_REQUEST / OLLAMA_UPSTREAM_ERROR }
  -> 任何失败响应都带 request_id、fallback.mode="static"、meta.latency_ms 与 log_id
```

前端 `assets/js/ai-debug.js` 的处理分支：

1. 解析 API base：`window.__API_BASE__` → `assets/js/config.js` 的 `apiBase`（默认空字符串表示同源）；`backend:false` 时强制纯直连。
2. 若允许后端（同源 HTTP/HTTPS 或显式配置了远程 `apiBase`）：先 `POST /api/ai/debug`，请求期间显示 loading 文案，成功后 AI 气泡抬头显示 `API PROXY / 模型 · REQ request_id`。
3. 后端返回结构化错误（如 504 `OLLAMA_TIMEOUT`）：显示错误码、消息和请求 ID，不再重试，保留静态页面使用。
4. 后端整体不可达（如纯静态托管的 404/非 JSON）：显示「后端代理不可用」，回退到原本的本地 Ollama 直连；直连也失败时展示启动 `npm start` / `ollama serve` 的说明。
5. `file://` 且未配置远程后端：直接走本地 Ollama 直连，并在面板标题旁标注「静态直连」。

### 2.4 健康检查

```text
GET /api/health
  -> 查询 SQLite 行数（works / posts / debug_logs）
  -> 1200ms 超时探测 OLLAMA_HOST/api/tags
  -> DB 正常时固定 HTTP 200：
       Ollama 可达 -> status="ok"
       Ollama 不可达/超时 -> status="degraded"，ollama.reachable=false
  -> DB 异常 -> HTTP 503，status="error"
```

## 3. 数据模型

表结构定义在 `server/schema.sql`：

| 表 | 关键字段 | 索引 / 约束 | 用途 |
| --- | --- | --- | --- |
| `works` | id, title, summary, tech_stack, repo_url, demo_url, evidence_type, created_at | PK id；`idx_works_created_at(created_at)` | 作品列表与技术栈筛选 |
| `posts` | id, slug, title, summary, content_path, tags, published_at | PK id；UNIQUE slug；`idx_posts_published_at(published_at)` | 文章列表与标签筛选 |
| `debug_logs` | id, request_id, model, prompt_excerpt, status, latency_ms, error_message, created_at | PK id；UNIQUE request_id；`idx_debug_logs_created_at(created_at)` | AI 调试请求审计与降级追踪 |

种子数据（`server/seed-data.js`）：32 条 works（7 条与站点页面一致的真实条目 + 25 条明确标注「演示作品…种子数据（非真实项目）」）、32 条 posts（5 篇真实文章 + 27 条明确标注「演示文章…非真实发布」）。`repo_url` / `demo_url` 在没有真实地址时为 `null`，不使用假仓库链接。

## 4. 目录与模块职责

```text
server/
  app.js          中间件顺序：request_id/日志 → CORS → JSON 解析 → API → API 404 → 静态白名单 → 页面 404 → 错误处理
  server.js       加载配置、打开 DB、建表/种子、监听、SIGINT/SIGTERM 优雅关闭
  config.js       dotenv 读取 .env，默认值集中管理，相对路径按项目根解析
  db.js           better-sqlite3 / node:sqlite 双驱动适配；事务封装；查询 prepared statements
  logger.js       JSONL 追加到 LOG_DIR/app.log，错误同步输出到 stderr
  schema.sql      三张业务表与索引
  seed-data.js    确定性种子数据
  lib/validation.js  纯函数：parseLimit、parseFilterText、escapeLike、redactSensitive、validateDebugPayload
  lib/cors.js        同源放行 + 白名单判断
  lib/ollama.js      /api/tags 健康探测、/api/chat 代理、错误分类、AbortController 超时
scripts/          init-db、init-test-data、bench-query、bench-api、incident-test、verify
tests/            node:test 单元测试（9 个用例）
evidence/         实测报告与复盘文档
```

## 5. 运行形态与降级边界

| 运行形态 | 页面 | `/api/*` | AI 面板 |
| --- | --- | --- | --- |
| 直接打开 HTML（file://） | 可浏览；截图 API 受安全上下文限制 | 不可用 | 跳过代理，直连本机 Ollama |
| `python -m http.server 5500` | 可浏览 | 不存在（404/501） | 尝试代理失败后回退直连 |
| GitHub Pages | 可浏览，全部相对路径 | 不存在 | 同上；可在 `config.js` 配远程 `apiBase` 并设置后端 `ALLOWED_ORIGIN` |
| `npm start` 本地 | Express 托管 | 可用 | 代理优先，5 秒超时降级 |
| `docker compose up` | 设计为同上 | 设计为同上 | **未实测（本机无 Docker）** |
| Render / Railway / Fly.io | 设计为同上 | 设计为同上 | **未实测（需账号与域名）** |

## 6. 已知限制（如实列出）

- 实际数据库驱动是 `node:sqlite`，不是默认设想的 `better-sqlite3`（本机原生安装卡住）；`db.js` 保留优先加载 `better-sqlite3` 的适配层，但该路径未在本机成功实测。
- Docker 镜像未构建验证；`node:22-bookworm-slim` 与 `node:sqlite` 的组合基于 Node 22.5+ 的 API 推断，需要在有 Docker 的机器实际构建确认。
- 没有真实 Ollama 模型回复的实测证据；只验证了不可达、超时、日志落库与降级。
- 单进程、单文件 SQLite，未做连接池、限流、鉴权、HTTPS、反向代理、监控告警；适合个人作品集与求职证据展示，不应宣称生产高并发。
- 演示数据中 25 条 works / 27 条 posts 是合成种子数据，已在标题与 `evidence_type`/摘要中明确标注，不应当作真实项目或文章引用。
