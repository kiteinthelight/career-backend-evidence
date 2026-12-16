# Ollama 本地模型集成实测（ollama-integration）

> 日期：2026-12-16。本机已安装并运行 Ollama 0.40.22，模型 `qwen2.5:0.5b`（397 MB）。本文记录：本机 Ollama 环境、后端如何调用 `/api/generate`、真实成功响应、真实不可达降级响应与边界。

## 1. 环境与模型实测

| 项目 | 实测值 | 来源 |
| --- | --- | --- |
| Ollama 版本 | `0.40.22`（`ollama version is 0.40.22`；`GET http://127.0.0.1:11434/api/version` → `{"version":"0.40.22"}`） | `evidence/env-check-2026-12-16.txt` |
| 进程/监听 | `ollama.exe` 监听 `127.0.0.1:11434` | `tasklist` / `netstat` |
| 已安装模型 | `qwen2.5:0.5b`，大小 397 MB | `ollama list` |
| 命令说明 | Git Bash 未继承 Ollama PATH；完整路径 `<LOCAL_USER>\AppData\Local\Programs\Ollama\ollama.exe`，或直接用 HTTP API `http://127.0.0.1:11434` | 实测 |
| 容器访问宿主机 | `docker exec zhanglv-api node -e "fetch('http://host.docker.internal:11434/api/version')..."` → `OK {"version":"0.40.22"}` | 实测 |
| 拉取命令 | 实际执行 `ollama pull qwen2.5:0.5b`，耗时 1 分 52 秒，成功 | 终端输出 |
| 模型选型说明 | `llava`（约 4.7 GB，视觉）未下载；本次用 `qwen2.5:0.5b` 只验证“本地模型部署 + 后端接口集成”的文本生成链路。模型能力有限，回答可能不通顺，仅作链路证据 | — |

## 2. 集成方式

- 后端接口：`POST /api/assistant/tip`（`mysql-api/server.js`），由 `mysql-api/lib/ollama.js` 调用 Ollama。
- 调用目标：`${OLLAMA_HOST}/api/generate`。容器内 `OLLAMA_HOST=http://host.docker.internal:11434`（`docker-compose.yml` 配置 `extra_hosts: host.docker.internal:host-gateway`）；宿主机进程默认 `http://127.0.0.1:11434`。
- 请求体：`{ "model": "qwen2.5:0.5b", "prompt": "...", "stream": false, "options": { "temperature": 0.3, "num_predict": 60 } }`。
- Prompt 注入真实数据库上下文：线路名称/起终点/里程 + 查询日期的前 5 个班次（时间、状态、核载）+ 学生问题；要求“不超过 40 个汉字、只输出一句话、不要编造未提供的班次”。
- 超时与降级：`AbortController` + `OLLAMA_TIMEOUT_MS`（默认 90000 ms）。不可达 → `503 OLLAMA_UNAVAILABLE`；超时 → `504 OLLAMA_TIMEOUT`；非 2xx → `502 OLLAMA_HTTP_ERROR`；空响应 → `502 OLLAMA_EMPTY_RESPONSE`。失败时返回规则降级建议 `fallback:{ mode:"rule", suggestion }`，基于当天真实班次生成。
- 健康检查：`GET /api/health` 用 `OLLAMA_HEALTH_TIMEOUT_MS=1200` 探测 `/api/tags`，返回 `ollama.status=reachable/unreachable`、可用模型列表。

## 3. 真实成功响应（已实测）

```bash
curl -s -X POST http://127.0.0.1:3001/api/assistant/tip \
  -H "Content-Type: application/json" \
  -d '{"route_id":7,"date":"2026-12-20","question":"早上第一节课在博文楼，几点出门？"}'
```

实测结果（2026-12-16 02:33 UTC 左右，由 `npm run verify:mysql` 复跑确认）：

```json
{
  "ok": true,
  "request_id": "req_05e49f8e51fa",
  "model": "qwen2.5:0.5b",
  "answer": "东门—博文楼摆渡：06:30出门，06:45、07:00、07:15、07:30各门下车。",
  "latency_ms": 303.5,
  "fallback": null
}
```

- 上游：Ollama `/api/generate` 真实生成；`context.route` 来自 MySQL `shuttle_routes`，`context.next_trips` 来自 `trips`（5 条）。
- 耗时说明：暖机后 303.5 ms；冷启动时本机 CPU 首次生成很慢（单独直连实测 40 tokens 用时 69.57 s，其中 load 12.08 s），因此把默认超时设为 90000 ms，并在文档中如实记录；不要宣称“毫秒级大模型推理”。模型常驻后（Ollama 默认 5 分钟）响应很快。

## 4. 真实降级验证（Ollama 不可达）

为了在不动运行中 compose 栈的前提下验证降级，另起一个临时 API 实例指向关闭端口：

```bash
API_PORT=3011 OLLAMA_HOST=http://127.0.0.1:59999 MYSQL_PORT=3307 REDIS_URL=redis://127.0.0.1:6380 node mysql-api/server.js
curl -s http://127.0.0.1:3011/api/health
curl -s -X POST http://127.0.0.1:3011/api/assistant/tip -H "Content-Type: application/json" -d '{"route_id":7,"date":"2026-12-20","question":"几点出门？"}'
```

实测（真实输出）：

```json
{
  "status": "degraded",
  "db": "ok",
  "redis": "ok",
  "ollama": { "status": "unreachable", "reachable": false, "error_code": "ECONNREFUSED", "error": "无法连接到 Ollama 服务" }
}
```

```json
{
  "ok": false,
  "request_id": "req_5f5306283096",
  "error": {
    "code": "OLLAMA_UNAVAILABLE",
    "message": "无法连接 Ollama（http://127.0.0.1:59999，ECONNREFUSED）",
    "retryable": true,
    "details": { "host": "http://127.0.0.1:59999", "cause": "ECONNREFUSED", "latency_ms": 2.7 }
  },
  "latency_ms": 2.9,
  "fallback": {
    "mode": "rule",
    "suggestion": "「东门—博文楼摆渡」从 东门候车点 开往 博文楼，当天最近一班 06:30，末班 07:30。建议提前 10 分钟到站候车；详细分析暂不可用，请以站牌与现场调度为准。"
  }
}
```

- 实测 HTTP 状态：`503`；`curl -w time_total`：`0.007465s`（服务自身统计 2.9 ms）。
- 结论：Ollama 不可达时 AI 建议接口快速返回结构化错误与规则建议；MySQL/Redis 与其他接口不受影响（`health.db=ok`、`health.redis=ok`）。

## 5. 边界与如实标注

- 【已实测】本机 Ollama 0.40.22 运行、`qwen2.5:0.5b` 模型可用、容器到宿主机 Ollama 网络可达、`/api/assistant/tip` 真实生成成功、不可达降级 503。
- 【未实测】Ollama 挂起（TCP 黑洞）在本业务后端上的 504 超时：代码路径与 SQLite 版 `evidence/incident-ollama-timeout.md` 相同（`AbortController` 超时 → 504），且开发中曾实测到一次 30001.5 ms 超时触发降级返回规则建议（当时 `OLLAMA_TIMEOUT_MS=30000`）；未再次布置黑洞端口复测，不把它写成“已复测”。
- 【未实测】视觉模型 `llava` 的图像理解链路；本次只验证文本生成。
- 生成内容仅作辅助参考：0.5B 小模型可能给出不严谨建议，产品上仍以站牌与现场调度为准，并在 prompt 中禁止编造班次。
