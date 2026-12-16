# 故障复盘：Ollama 未启动/挂起时 `/api/ai/debug` 超时

> 本文由 `scripts/incident-test.js` 在 2026-12-15T12:49:54.917Z 真实运行后生成。修复前后数据均来自本次本机实验；未运行真实 Ollama 模型，因此模型成功回复路径标注为“未实测”。

## 1. 结论摘要

| 场景 | 实测结果 | 耗时 | 是否通过 |
| --- | --- | ---: | --- |
| 修复前：无超时保护直连挂起上游（TCP 黑洞） | 8000 ms 观察窗口结束时请求仍处于 pending，只能由实验主动中止 | ≥ 8039 ms（实验上限） | 复现成功 |
| 修复后：Ollama 端口不可达（真实未启动等效） | HTTP 503，`OLLAMA_UNAVAILABLE`，结构化 JSON + request_id | 25.5 ms | 通过 |
| 修复后：Ollama 挂起（TCP 黑洞） | HTTP 504，`OLLAMA_TIMEOUT`，debug_logs 状态 `timeout` | 5032.8 ms | 通过 |

## 2. 复现环境与命令

| 项目 | 值 |
| --- | --- |
| 生成时间 | 2026-12-15T12:49:54.917Z |
| Node.js | v22.23.4 |
| 操作系统 | win32 node / x64 |
| 真实 Ollama | 未启动：本机 `http://127.0.0.1:11434` 当前不可达；本次用“端口不可达 + TCP 黑洞”模拟 |
| 黑洞端口 | `http://127.0.0.1:53070`（接受 TCP 连接但不返回任何 HTTP 响应，期间收到连接 6 次） |
| 后端超时参数 | `OLLAMA_TIMEOUT_MS=5000`；健康探测 `OLLAMA_HEALTH_TIMEOUT_MS=1200` |

```bash
npm run incident
```

脚本会临时启动黑洞端口与隔离数据库（`server/data/incident-*.sqlite`），并向 `server/logs/app.log` 追加真实请求日志；不会改动业务数据库 `server/data/portfolio.sqlite`。

## 3. 现象、根因与修复动作

### 3.1 现象

- 原始 AI 调试面板由浏览器直接 `fetch` 本机 Ollama 的 `/api/chat`，没有超时控制；当 Ollama 未启动或上游卡住时，面板只能一直显示加载态。
- 后端代理如果只写 `await fetch(...)` 而不设置 AbortController 超时，挂起的上游连接会让 HTTP 请求长期占用，前端拿不到明确错误，日志里也看不出是上游超时还是服务崩溃。

### 3.2 修复前复现（无超时保护直连 TCP 黑洞）

实验方式：向“接受连接但不响应”的本地端口发送与旧版前端相同的 `/api/chat` 请求，不设置超时；最多等待 8 秒，观察请求是否返回。

```text
观察窗口: 8000 ms
实际观察: 8039 ms
窗口结束时仍未返回: 是（请求处于 pending，被实验主动 abort 清理）
黑洞端口累计连接数: 6
```

> 说明：8 秒是实验观察上限，不是“请求只会卡 8 秒”。真正没有超时保护时，是否结束取决于操作系统 TCP 层，可能持续数十秒到数分钟，且前端没有结构化错误。

### 3.3 修复动作

1. **后端超时：**`server/lib/ollama.js` 用 `AbortController` + `setTimeout` 包裹整个 `/api/chat` 请求（连接、响应头、响应体读取），默认 `OLLAMA_TIMEOUT_MS=5000`。
2. **结构化降级：**超时返回 HTTP 504 与 `{ ok:false, request_id, error:{ code:"OLLAMA_TIMEOUT", message, retryable, details }, fallback:{ mode:"static", ... } }`；端口不可达返回 HTTP 503 + `OLLAMA_UNAVAILABLE`，不会挂起。
3. **可追踪：**每次 `/api/ai/debug` 都生成 `request_id`，写入 `debug_logs`（`status=timeout/upstream_error/success`、`latency_ms`、脱敏后的 `prompt_excerpt`），同时访问日志与降级事件写入 `server/logs/app.log`。
4. **健康检查不拖死：**`/api/health` 用独立 1200 ms 超时探测 `/api/tags`，Ollama 不可达时返回 200 + `status:"degraded"`，数据库与其余接口保持可用。
5. **前端降级：**`assets/js/ai-debug.js` 优先请求后端；收到结构化错误时展示错误码、消息与 request_id；后端整体不可达时回退到原本地 Ollama 直连说明。

## 4. 修复后验证

### 4.1 场景 A：Ollama 端口不可达（真实未启动等效）

```json
{
  "ok": true,
  "status": "degraded",
  "service": "zhiyuan-portfolio-api",
  "version": "1.0.0",
  "timestamp": "2026-12-15T12:50:03.410Z",
  "uptime_s": 0.4,
  "request_id": "req_31808f6a1bed",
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
    "host": "http://127.0.0.1:53084",
    "latency_ms": 2,
    "error_code": "ECONNREFUSED",
    "error": "无法连接到 Ollama 服务"
  }
}
```

请求 `POST /api/ai/debug`：

```json
{
  "ok": false,
  "request_id": "req_d6768ef4dde2",
  "error": {
    "code": "OLLAMA_UNAVAILABLE",
    "message": "无法连接 Ollama（http://127.0.0.1:53084，ECONNREFUSED）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。",
    "retryable": true,
    "details": {
      "host": "http://127.0.0.1:53084",
      "cause": "ECONNREFUSED",
      "latency_ms": 3.6
    }
  },
  "fallback": {
    "mode": "static",
    "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
  },
  "meta": {
    "model": "llava",
    "timeout_ms": 5000,
    "latency_ms": 4.6,
    "log_id": 1
  }
}
```

- 实测 HTTP 状态：**503**
- 实测端到端耗时：**25.5 ms**
- 关键错误码：`OLLAMA_UNAVAILABLE`

### 4.2 场景 B：Ollama 挂起（TCP 黑洞，模拟上游不响应）

修后首个 `/api/health` 快照：

```json
{
  "ok": true,
  "status": "degraded",
  "service": "zhiyuan-portfolio-api",
  "version": "1.0.0",
  "timestamp": "2026-12-15T12:50:06.177Z",
  "uptime_s": 2.7,
  "request_id": "req_dc973cdfc063",
  "db": {
    "status": "ok",
    "driver": "node:sqlite",
    "works": 32,
    "posts": 32,
    "debug_logs": 0
  },
  "ollama": {
    "status": "unreachable",
    "reachable": false,
    "host": "http://127.0.0.1:53070",
    "latency_ms": 1202.8,
    "error_code": "TIMEOUT",
    "error": "Ollama 健康检查超过 1200 ms 未响应"
  }
}
```

请求 `POST /api/ai/debug`（完整降级响应）：

```json
{
  "ok": false,
  "request_id": "req_fe8c014efa1e",
  "error": {
    "code": "OLLAMA_TIMEOUT",
    "message": "Ollama 在 5000 ms 内未响应，已返回结构化降级错误；静态页面、作品与文章接口不受影响。",
    "retryable": true,
    "details": {
      "timeout_ms": 5000,
      "host": "http://127.0.0.1:53070",
      "latency_ms": 5007.3
    }
  },
  "fallback": {
    "mode": "static",
    "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
  },
  "meta": {
    "model": "llava",
    "timeout_ms": 5000,
    "latency_ms": 5008.4,
    "log_id": 1
  }
}
```

`GET /api/debug/logs?limit=5` 中对应记录：

```json
{
  "id": 1,
  "request_id": "req_fe8c014efa1e",
  "model": "llava",
  "prompt_excerpt": "Ollama 挂起时，/api/ai/debug 应在 5 秒内返回结构化降级错误。",
  "status": "timeout",
  "latency_ms": 5008,
  "error_message": "OLLAMA_TIMEOUT: Ollama 在 5000 ms 内未响应，已返回结构化降级错误；静态页面、作品与文章接口不受影响。",
  "created_at": "2026-12-15T12:50:11.202Z"
}
```

`server/logs/app.log` 中同一 `request_id` 的真实日志行：

```jsonl
{"ts":"2026-12-15T12:50:11.210Z","level":"warn","event":"ai_debug_degraded","request_id":"req_fe8c014efa1e","code":"OLLAMA_TIMEOUT","status":504,"model":"llava","latency_ms":5008.4,"log_id":1}
{"ts":"2026-12-15T12:50:11.211Z","level":"info","event":"request","request_id":"req_fe8c014efa1e","method":"POST","path":"/api/ai/debug","status":504,"duration_ms":5028.8}
```

同时访问 `GET /api/works?tech=Node&limit=2` 验证 AI 降级不影响其他接口：

```json
{
  "status": 200,
  "ok": true,
  "count": 2,
  "request_id": "req_5f74db8e4c4e"
}
```

### 4.3 修复前后对比

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 上游挂起时返回时间 | 8 秒观察窗口结束仍 pending | 5032.8 ms 返回 HTTP 504 |
| 错误形态 | 无响应 / 只能前端超时 | 结构化 JSON，错误码 `OLLAMA_TIMEOUT` |
| 是否可追踪 | 无 request_id、无落库 | request_id=`req_fe8c014efa1e`，debug_logs.log_id=1，app.log 有对应事件 |
| 端口不可达 | 原始直连只能等浏览器/网络层失败 | 25.5 ms 返回 HTTP 503 + `OLLAMA_UNAVAILABLE` |
| 其他接口可用性 | 不受影响但无统一说明 | `/api/works` 仍返回 HTTP 200，2 条数据 |

## 5. 未实测项与下一步

- **真实 Ollama 成功路径未实测：**本机未安装/未启动 Ollama，也没有 `llava` 等视觉模型，因此 `/api/chat` 返回 200 并生成回复的路径只完成代码与单元验证，未拿到真实模型输出。
- **人工补测：**启动 Ollama 并 `ollama pull llava` 后，执行 `curl -X POST http://localhost:3000/api/ai/debug -H "Content-Type: application/json" -d '{"prompt":"用一句话说明你是谁"}'`，确认返回 `ok:true` 与 `data.reply`，再打开 `/?debug=1` 面板截图。
- 生产环境还应考虑：熔断/重试退避、并发上限、按模型队列、监控告警；当前最小版本只保证 5 秒超时 + 结构化降级 + 可追踪日志。
