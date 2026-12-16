# 接口压测记录（bench-api）

> 本文由 `scripts/bench-api.js` 在 2026-12-15T12:48:48.621Z 对本机服务真实发请求后生成；没有手工填写性能数字。

## 1. 运行环境与命令

| 项目 | 值 |
| --- | --- |
| 生成时间 | 2026-12-15T12:48:48.621Z |
| 压测端 Node.js | v22.23.4（Windows_NT 10.0.26300 / x64） |
| 压测端 CPU | AMD Ryzen 9 8940HX with Radeon Graphics（32 逻辑核） |
| 被测服务 | http://127.0.0.1:3000（本机回环地址，单进程 Express） |
| 并发 | 10 个异步 worker |
| 每接口请求数 | 预热 20 次 + 正式 300 次 |
| 单请求超时 | 10000 ms |

```bash
# 终端 1：启动服务
npm start
# 终端 2：执行压测（可用 BASE_URL / TOTAL / CONCURRENCY / WARMUP 覆盖默认值）
npm run bench:api
```

压测开始前 `/api/health` 的真实快照：

```json
{
  "ok": true,
  "status": "degraded",
  "service": "zhiyuan-portfolio-api",
  "version": "1.0.0",
  "timestamp": "2026-12-15T12:48:48.661Z",
  "uptime_s": 92.6,
  "request_id": "req_ea9b4e2367f9",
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
    "latency_ms": 2.1,
    "error_code": "ECONNREFUSED",
    "error": "无法连接到 Ollama 服务"
  }
}
```

说明：`/api/health` 每次都会实时探测 Ollama。本次快照中 Ollama 状态为 `unreachable`（`ECONNREFUSED`），因此健康检查的延迟包含本机连接被拒绝的探测耗时；`/api/works` 只访问 SQLite，不受 Ollama 影响。

## 2. 吞吐、错误率与状态码

| 接口 | 正式请求数 | 成功 | 错误数 | 错误率 | 总耗时(s) | QPS | 状态码分布 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /api/health` | 300 | 300 | 0 | 0% | 0.518 | 579.6 | 200×300 |
| `GET /api/works?tech=Node&limit=20` | 300 | 300 | 0 | 0% | 0.255 | 1175.1 | 200×300 |

## 3. 延迟分布（单位：毫秒）

| 接口 | 有效样本 | 最小 | 平均 | 中位 | P95 | P99 | 最大 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /api/health` | 300 | 12.024 | 17.025 | 16.813 | 18.757 | 23.6 | 25.278 |
| `GET /api/works?tech=Node&limit=20` | 300 | 2.158 | 8.357 | 8.425 | 10.27 | 10.727 | 10.971 |

> 延迟样本只统计完成 HTTP 往返并读完响应体的请求；网络异常/超时单独计入错误数。P95 采用 nearest-rank 计算。

## 4. 结果解读与边界

1. 两个接口均未出现 HTTP 错误或网络错误时，错误率为 0%；若出现错误，上表会如实列出错误数与状态码分布。
2. `/api/health` 的耗时主要来自 Ollama 探测（本次 `unreachable`，探测耗时 2.1 ms），这部分是真实依赖开销，不应当通过缓存或删掉探测来美化。
3. `/api/works?tech=Node&limit=20` 的查询命中 `idx_works_created_at` 索引扫描，并返回 20 条数据；响应包含完整 JSON 字段。
4. **边界：**这是同一台电脑回环网络、单个 Node 进程、SQLite 本地文件、无 TLS、无反向代理的轻量压测，只能证明本地接口在设定并发下的实测表现，**不能证明生产环境或大流量高并发能力**。真实上线还需要进程管理、反向代理、连接池/数据库选型、限流、监控与容量规划。
5. 原始证据：服务端访问日志在 `server/logs/app.log`（每行包含 request_id、method、path、status、duration_ms），可用 `tail` 或 `Get-Content -Tail` 对照本次压测。
