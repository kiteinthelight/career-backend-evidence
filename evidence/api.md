# API 文档（纸鸢作品集可选后端）

- Base URL（本地）：`http://localhost:3000` 或 `http://127.0.0.1:3000`
- 数据格式：请求与响应均为 `application/json; charset=utf-8`
- 响应头：所有响应带 `X-Request-Id`；`/api/*` 带 `Cache-Control: no-store`
- 实测记录：`evidence/verification.md`（16/16 通过）、`evidence/incident-ollama-timeout.md`、`evidence/bench-api.md`
- 说明：以下示例为真实请求的响应快照；`request_id`、时间戳、行数会随运行变化，字段结构固定。

## 1. 通用约定

成功响应：

```json
{
  "ok": true,
  "request_id": "req_595cd72b5aba",
  "data": [],
  "meta": {}
}
```

错误响应（所有 HTTP 4xx/5xx API 错误统一结构）：

```json
{
  "ok": false,
  "request_id": "req_295e025fc00d",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "limit 必须在 1 到 100 之间",
    "retryable": false,
    "details": { "field": "limit", "max": 100 }
  }
}
```

`/api/ai/debug` 的降级错误额外包含 `fallback` 与 `meta`：

```json
{
  "ok": false,
  "request_id": "req_595cd72b5aba",
  "error": { "code": "OLLAMA_UNAVAILABLE", "message": "...", "retryable": true, "details": {} },
  "fallback": { "mode": "static", "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。" },
  "meta": { "model": "llava", "timeout_ms": 5000, "latency_ms": 2.4, "log_id": 2 }
}
```

### 错误码表

| HTTP | `error.code` | 触发条件 | 是否可重试 | 备注 |
| ---: | --- | --- | --- | --- |
| 400 | `VALIDATION_ERROR` | 查询参数/请求体字段不合法（limit 越界、limit 非整数、prompt 为空或超长、model 非法、temperature 越界、images 非数组/超限） | 否 | `error.details` 给出字段线索；`/api/ai/debug` 同时写 `debug_logs(status=validation_error)` |
| 400 | `INVALID_JSON` | 请求体不是合法 JSON | 否 | Express body-parser 错误统一转换 |
| 403 | `CORS_ORIGIN_DENIED` | 请求带 `Origin` 且不在 `ALLOWED_ORIGIN` 白名单、也不是同源 | 否 | 仅 API / 预检返回 JSON 403 |
| 404 | `NOT_FOUND` | 未知 `/api/*` 路径或方法不匹配 | 否 | 未知非 API 路径返回 404 HTML 页面 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过 `express.json` 限制（默认 4mb） | 否 | 可通过代码配置调整 |
| 500 | `INTERNAL_ERROR` | 未捕获异常 | 视情况 | 响应不暴露堆栈，堆栈写 `server/logs/app.log` |
| 502 | `OLLAMA_MODEL_NOT_FOUND` | Ollama 返回 404（模型未拉取） | 否 | 提示 `ollama pull <model>` |
| 502 | `OLLAMA_BAD_REQUEST` | Ollama 返回 400（如纯文本模型不支持图片） | 否 | 上游摘要脱敏截断后放在 `details.upstream_excerpt` |
| 502 | `OLLAMA_UPSTREAM_ERROR` | Ollama 返回其他非 2xx | 是 | — |
| 502 | `OLLAMA_BAD_RESPONSE` / `OLLAMA_EMPTY_RESPONSE` | 上游返回非 JSON 或空回复 | 是 | — |
| 503 | `OLLAMA_UNAVAILABLE` | 连接 Ollama 失败（如 `ECONNREFUSED`） | 是 | 快速返回，不挂起；实测 25.5 ms |
| 504 | `OLLAMA_TIMEOUT` | Ollama 在 `OLLAMA_TIMEOUT_MS`（默认 5000 ms）内未完成 | 是 | 实测 5032.8 ms 返回；写 `debug_logs(status=timeout)` |

## 2. `GET /api/health`

返回服务状态、数据库状态与行数、Ollama 可达性。Ollama 不可达时仍返回 HTTP 200，`status="degraded"`；数据库异常时返回 503。

```bash
curl -s http://localhost:3000/api/health
```

实测响应（2026-12-15T12:50:48.528Z，Ollama 未启动）：

```json
{
  "ok": true,
  "status": "degraded",
  "service": "zhiyuan-portfolio-api",
  "version": "1.0.0",
  "timestamp": "2026-12-15T12:50:48.528Z",
  "uptime_s": 212.5,
  "request_id": "req_ff16b7e58a4e",
  "db": {
    "status": "ok",
    "driver": "node:sqlite",
    "works": 32,
    "posts": 32,
    "debug_logs": 1
  },
  "ollama": {
    "status": "unreachable",
    "reachable": false,
    "host": "http://127.0.0.1:11434",
    "latency_ms": 1.8,
    "error_code": "ECONNREFUSED",
    "error": "无法连接到 Ollama 服务"
  }
}
```

字段说明：

| 字段 | 含义 |
| --- | --- |
| `status` | `ok`（DB 与 Ollama 都可达）/ `degraded`（DB 正常、Ollama 不可达或超时）/ `error`（DB 异常，HTTP 503） |
| `db.driver` | 实际使用的 SQLite 驱动：本机为 `node:sqlite` |
| `db.works/posts/debug_logs` | 三张表当前行数 |
| `ollama.status/reachable` | `ok`+true 或 `unreachable`+false；超时时 `error_code="TIMEOUT"` |
| `ollama.latency_ms` | 本次 `/api/tags` 探测耗时（最长受 `OLLAMA_HEALTH_TIMEOUT_MS=1200` 限制） |

## 3. `GET /api/works?tech=&limit=`

按技术栈子串筛选（大小写不敏感），按 `created_at DESC, id DESC` 倒序。

| 参数 | 类型 | 必填 | 规则 |
| --- | --- | --- | --- |
| `tech` | string | 否 | 去空格后长度 ≤ 60，不允许控制字符；`%`、`_`、`\` 会被转义为字面量 |
| `limit` | integer | 否 | 默认 20，范围 1–100；`0`、负数、小数、`abc`、`>100` 均 400 |

```bash
curl -s "http://localhost:3000/api/works?tech=Node&limit=2"
```

实测响应（节选结构与真实字段）：

```json
{
  "ok": true,
  "request_id": "req_ec7b7e8e8038",
  "data": [
    {
      "id": 1,
      "title": "纸鸢作品集 · 后端增强",
      "summary": "在不破坏 GitHub Pages 纯静态可用性的前提下，为静态站点增加 Node.js + Express + SQLite 可选后端：作品/文章查询、Ollama 调试代理（5 秒超时降级）、请求日志与可复现压测脚本。",
      "tech_stack": "Node.js / Express / SQLite / Ollama",
      "repo_url": null,
      "demo_url": null,
      "evidence_type": "personal_project",
      "created_at": "2026-12-15T09:00:00.000Z"
    }
  ],
  "meta": { "count": 1, "limit": 2, "tech": "Node" }
}
```

> 示例为截取第一条；实际 `limit=2` 会返回 2 条（含一条明确标注「演示作品 · 种子数据」的记录）。

参数错误实测：

```bash
curl -s -i "http://localhost:3000/api/works?limit=0"
```

```json
{
  "ok": false,
  "request_id": "req_295e025fc00d",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "limit 必须在 1 到 100 之间",
    "retryable": false,
    "details": { "field": "limit", "max": 100 }
  }
}
```

## 4. `GET /api/posts?tag=&limit=`

按标签子串筛选（`%`、`_`、`\` 转义），按 `published_at DESC, id DESC` 倒序。参数规则同 `/api/works`。

| 参数 | 类型 | 必填 | 规则 |
| --- | --- | --- | --- |
| `tag` | string | 否 | 去空格后长度 ≤ 60，不允许控制字符 |
| `limit` | integer | 否 | 默认 20，范围 1–100 |

```bash
curl -s "http://localhost:3000/api/posts?tag=%E5%90%8E%E7%AB%AF&limit=2"
```

实测响应：

```json
{
  "ok": true,
  "request_id": "req_d9ad982fa85d",
  "data": [
    {
      "id": 1,
      "slug": "static-site-to-backend-api",
      "title": "从静态站点到可选后端：接口、目录与降级边界怎么设计",
      "summary": "记录为什么给 GitHub Pages 作品集增加 Node.js + Express + SQLite 可选后端，以及目录拆分、API 约定和不破坏纯静态浏览的约束。",
      "content_path": "posts/2026-12-static-site-to-backend-api.html",
      "tags": "后端,Node.js,Express,SQLite,架构",
      "published_at": "2026-12-15T08:00:00.000Z"
    },
    {
      "id": 7,
      "slug": "demo-post-s02",
      "title": "演示文章 S02 · 种子数据（非真实发布）",
      "summary": "演示条目：用于验证 /api/posts 的标签筛选、排序与 limit 上限，不对应真实文章。",
      "content_path": null,
      "tags": "演示,种子数据,后端",
      "published_at": "2026-10-01T08:00:00.000Z"
    }
  ],
  "meta": { "count": 2, "limit": 2, "tag": "后端" }
}
```

## 5. `POST /api/ai/debug`

接收 `{ prompt, model? }`，可选字段 `context`、`temperature`、`images`；后端拼装 system + user 消息后代理到 `${OLLAMA_HOST}/api/chat`，整体超时 `OLLAMA_TIMEOUT_MS`（默认 5000 ms）。

| 字段 | 类型 | 必填 | 规则 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 去空格后 1–4000 字符 |
| `model` | string | 否 | 默认 `OLLAMA_MODEL`（默认 `llava`）；只允许字母数字与 `._:/-`，长度 1–80 |
| `context` | string | 否 | 最多截取 4000 字符（前端用于附页面结构） |
| `temperature` | number | 否 | 0–1，默认 0.35 |
| `images` | string[] | 否 | 最多 2 张；接受 `data:image/(png\|jpeg\|webp);base64,...` 或纯 base64；单张 base64 ≤ 3,000,000 字符；发送给 Ollama 前去掉 data URL 前缀 |

成功响应（需真实 Ollama 运行，**本机未实测**）：

```json
{
  "ok": true,
  "request_id": "req_xxxxxxxxxxxx",
  "data": {
    "reply": "模型返回的文本",
    "model": "llava",
    "latency_ms": 1234.5,
    "source": "ollama",
    "log_id": 10
  },
  "meta": { "request_latency_ms": 1236.0 }
}
```

不可达降级实测（Ollama 未启动，HTTP 503，耗时 13.3 ms）：

```bash
curl -s -i -X POST http://localhost:3000/api/ai/debug \
  -H "Content-Type: application/json" \
  -d '{"prompt":"检查首页标题对齐","model":"llava"}'
```

```json
{
  "ok": false,
  "request_id": "req_595cd72b5aba",
  "error": {
    "code": "OLLAMA_UNAVAILABLE",
    "message": "无法连接 Ollama（http://127.0.0.1:11434，ECONNREFUSED）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。",
    "retryable": true,
    "details": { "host": "http://127.0.0.1:11434", "cause": "ECONNREFUSED", "latency_ms": 2.1 }
  },
  "fallback": {
    "mode": "static",
    "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
  },
  "meta": { "model": "llava", "timeout_ms": 5000, "latency_ms": 2.4, "log_id": 2 }
}
```

超时降级实测（TCP 黑洞，HTTP 504，实测 5032.8 ms；完整日志见 `evidence/incident-ollama-timeout.md`）：

```json
{
  "ok": false,
  "request_id": "req_fe8c014efa1e",
  "error": {
    "code": "OLLAMA_TIMEOUT",
    "message": "Ollama 在 5000 ms 内未响应，已返回结构化降级错误；静态页面、作品与文章接口不受影响。",
    "retryable": true,
    "details": { "timeout_ms": 5000, "host": "http://127.0.0.1:53070", "latency_ms": 5007.3 }
  },
  "fallback": {
    "mode": "static",
    "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
  },
  "meta": { "model": "llava", "timeout_ms": 5000, "latency_ms": 5008.4, "log_id": 1 }
}
```

## 6. `GET /api/debug/logs?limit=20`

返回最近调试日志（`created_at DESC, id DESC`），`limit` 默认 20、范围 1–100。`prompt_excerpt` 与 `error_message` 在写入与读取时都经过脱敏处理：邮箱、11 位手机号、`sk-`/`ghp_` 等密钥、`Bearer` 令牌、`api_key=`/`token=`/`password=` 值会被替换。

```bash
curl -s "http://localhost:3000/api/debug/logs?limit=2"
```

实测响应：

```json
{
  "ok": true,
  "request_id": "req_8d8f1e2829ac",
  "data": [
    {
      "id": 2,
      "request_id": "req_595cd72b5aba",
      "model": "llava",
      "prompt_excerpt": "验收测试：检查首页对齐。联系方式 [邮箱已脱敏] / [手机号已脱敏]",
      "status": "upstream_error",
      "latency_ms": 2,
      "error_message": "OLLAMA_UNAVAILABLE: 无法连接 Ollama（http://127.0.0.1:11434，ECONNREFUSED）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。",
      "created_at": "2026-12-15T12:50:48.560Z"
    }
  ],
  "meta": { "count": 1, "limit": 2 }
}
```

`status` 取值：`success`、`timeout`、`upstream_error`、`validation_error`、`internal_error`。

## 7. CORS 配置

`ALLOWED_ORIGIN` 逗号分隔，默认：

```text
http://localhost:3000,http://127.0.0.1:3000,
http://localhost:5500,http://127.0.0.1:5500,
http://localhost:8080,http://127.0.0.1:8080,null
```

- 同源请求始终允许（即使端口通过 `PORT` 改动）；白名单内的 Origin 返回 `Access-Control-Allow-Origin: <origin>` 与 `Vary: Origin`。
- `null` 用于允许 `file://` 页面直接调用本机 API；如不需要可删掉。
- 部署 GitHub Pages 后，把 `https://<用户名>.github.io` 加入 `ALLOWED_ORIGIN`，并在 `assets/js/config.js` 填后端地址。
- 不在白名单的 API 请求返回 403 `CORS_ORIGIN_DENIED`（实测见 `evidence/verification.md` 第 10–11 项）。

## 8. 静态托管边界

Express 只托管以下路径，其余返回 404 页面：

- `/` 与 `index.html`、`about.html`、`skills.html`、`works.html`、`writing.html`、`404.html`
- `/assets/*`、`/posts/*`、`/evidence/*`（`.md` 以 `text/plain; charset=utf-8` 内联返回，方便浏览器直接查看证据）

因此 `GET /server/data/portfolio.sqlite`、`GET /.env`、`GET /server/app.js` 都不会返回文件内容。实测数据库路径为 404（`evidence/verification.md` 第 15 项）。
