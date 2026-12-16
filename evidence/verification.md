# 验收脚本实测记录（verification）

> 由 `scripts/verify.js` 在 2026-12-15T13:00:36.513Z 对 `http://127.0.0.1:3000` 真实请求生成。

- 总计：16 项；通过：16 项；失败：0 项。
- 环境：Node v22.23.4 / win32 x64

| # | 检查项 | 结果 | 实测详情 |
| ---: | --- | --- | --- |
| 1 | GET /api/health 返回 200 且包含 db 与 ollama 状态 | 通过 | HTTP 200, overall=degraded, db=ok, driver=node:sqlite, ollama=unreachable |
| 2 | GET /api/works?tech=Node 返回匹配数据 | 通过 | HTTP 200, count=5 |
| 3 | GET /api/works?limit=999 返回 400 参数校验错误 | 通过 | HTTP 400, code=VALIDATION_ERROR |
| 4 | GET /api/posts?tag=后端 返回匹配文章 | 通过 | HTTP 200, count=5, first=static-site-to-backend-api |
| 5 | POST /api/ai/debug 在 Ollama 不可用时返回结构化降级且不挂起 | 通过 | HTTP 503, code=OLLAMA_UNAVAILABLE, duration=11ms, request_id=req_fc2893ef468d |
| 6 | GET /api/debug/logs 能查到本次请求且 prompt 已脱敏 | 通过 | HTTP 200, found=true, status=upstream_error, latency_ms=2 |
| 7 | POST /api/ai/debug 非法 JSON 返回 400 INVALID_JSON | 通过 | HTTP 400, code=INVALID_JSON |
| 8 | POST /api/ai/debug 空 prompt 返回 400 VALIDATION_ERROR | 通过 | HTTP 400, code=VALIDATION_ERROR |
| 9 | 未知 API 返回 JSON 404 | 通过 | HTTP 404, code=NOT_FOUND |
| 10 | 白名单 Origin 返回 Access-Control-Allow-Origin | 通过 | ACAO=http://localhost:3000 |
| 11 | 非白名单 Origin 被 403 拒绝 | 通过 | HTTP 403, code=CORS_ORIGIN_DENIED |
| 12 | GET / 返回静态首页 HTML | 通过 | HTTP 200, bytes=44829 |
| 13 | GET /assets/css/style.css 返回 200 | 通过 | HTTP 200, bytes=82835 |
| 14 | GET /posts/2026-11-miniprogram-cloud.html 返回 200 | 通过 | HTTP 200 |
| 15 | 数据库文件不通过静态服务暴露 | 通过 | HTTP 404 |
| 16 | 未知页面返回 404 页面 | 通过 | HTTP 404 |

## 关键响应摘录

### `/api/health`

```json
{
  "ok": true,
  "status": "degraded",
  "service": "zhiyuan-portfolio-api",
  "version": "1.0.0",
  "timestamp": "2026-12-15T13:00:36.567Z",
  "uptime_s": 800.5,
  "request_id": "req_e2e04ea44a2a",
  "db": {
    "status": "ok",
    "driver": "node:sqlite",
    "works": 32,
    "posts": 32,
    "debug_logs": 3
  },
  "ollama": {
    "status": "unreachable",
    "reachable": false,
    "host": "http://127.0.0.1:11434",
    "latency_ms": 1.9,
    "error_code": "ECONNREFUSED",
    "error": "无法连接到 Ollama 服务"
  }
}
```

### `/api/works?tech=Node&limit=5`（只展示 meta 与第一条标题）

```json
{
  "ok": true,
  "meta": {
    "count": 5,
    "limit": 5,
    "tech": "Node"
  },
  "first": {
    "id": 1,
    "title": "纸鸢作品集 · 后端增强",
    "tech_stack": "Node.js / Express / SQLite / Ollama"
  }
}
```

### `POST /api/ai/debug`（Ollama 不可用时的结构化降级）

```json
{
  "status": 503,
  "duration_ms": 11,
  "body": {
    "ok": false,
    "request_id": "req_fc2893ef468d",
    "error": {
      "code": "OLLAMA_UNAVAILABLE",
      "message": "无法连接 Ollama（http://127.0.0.1:11434，ECONNREFUSED）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。",
      "retryable": true,
      "details": {
        "host": "http://127.0.0.1:11434",
        "cause": "ECONNREFUSED",
        "latency_ms": 1.5
      }
    },
    "fallback": {
      "mode": "static",
      "message": "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
    },
    "meta": {
      "model": "llava",
      "timeout_ms": 5000,
      "latency_ms": 1.7,
      "log_id": 4
    }
  }
}
```

### `/api/debug/logs` 中对应记录（已脱敏）

```json
{
  "id": 4,
  "request_id": "req_fc2893ef468d",
  "model": "llava",
  "prompt_excerpt": "验收测试：检查首页对齐。联系方式 [邮箱已脱敏] / [手机号已脱敏]",
  "status": "upstream_error",
  "latency_ms": 2,
  "error_message": "OLLAMA_UNAVAILABLE: 无法连接 Ollama（http://127.0.0.1:11434，ECONNREFUSED）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。",
  "created_at": "2026-12-15T13:00:36.594Z"
}
```
