# MySQL 慢查询 / 锁等待无超时保护（504 修复与复测）

> 由 `npm run incident:mysql` 在 2026-12-15T19:02:02.114Z 真实执行并自动写入本文件。
> 修复验证使用 `MYSQL_QUERY_TIMEOUT_MS=800`（生产默认 3000ms，测试用小阈值缩短等待）；全部数字来自本次真实输出。

## 1. 现象与根因

- 原实现 `pool.query(sql, params)` 没有查询超时。当 MySQL 出现表锁等待/慢查询时，HTTP 请求会一直挂起，占用 Express 连接与连接池中的 MySQL 连接。
- 复现方式：用一个真实 MySQL 连接执行 `LOCK TABLES trips WRITE, shuttle_routes READ` 阻塞 `/api/trips` 的 SELECT；修复前模式（`MYSQL_QUERY_TIMEOUT_MS=0`）下，客户端等待 2500ms 仍未拿到 HTTP 响应。
- 修复：在 `mysql-api/db.js` 统一为每条 SQL 附加 mysql2 `timeout`（`runQuery`），事务内查询同样生效；`mysql-api/lib/errors.js` 将 `PROTOCOL_SEQUENCE_TIMEOUT` / `ETIMEDOUT` 映射为 **504 `MYSQL_TIMEOUT`**，连接拒绝等不可用错误映射为 **503 `MYSQL_UNAVAILABLE`**，并由 `sendError` 记录同 `request_id` 的错误日志。
- 配置：`MYSQL_QUERY_TIMEOUT_MS`（默认 3000，0 仅用于关闭超时的对照实验）；本次修复验证设为 800ms。

## 2. 修复前 / 修复后 / 对照结果

| 场景 | 配置 | 客户端等待 | HTTP 状态 | 错误码 | 结构化返回 | 解锁后服务恢复 |
| --- | --- | ---: | --- | --- | --- | --- |
| 修复前（真实表锁阻塞） | `MYSQL_QUERY_TIMEOUT_MS=0` | 2511.4ms 客户端主动中止（TimeoutError），未收到响应 | 无 | 无 | 否（挂起） | `/api/health` 200，db=ok；该客户端已断开的请求未产生 request 完成日志（日志数组为空） |
| 修复后（真实表锁阻塞） | `MYSQL_QUERY_TIMEOUT_MS=800` | 813.1ms | **504** | **MYSQL_TIMEOUT** | 是 | `/api/health` 200，db=ok；正常 trips 请求 200 / 4.5ms / 20 条 |
| 对照：MySQL 端口 59997 不可达 | `MYSQL_QUERY_TIMEOUT_MS=800` | 4.5ms | **503** | **MYSQL_UNAVAILABLE** | 是 | 健康检查 HTTP 503，db=error |

## 3. 真实响应摘要（原文）

### 3.1 修复前：客户端 2.5s 超时中止，未收到 HTTP 响应

- 客户端耗时：2511.4ms；结果：`TimeoutError: The operation was aborted due to timeout`；未拿到 HTTP 状态码。
- 解锁后服务端日志（`finish` 事件未触发，该客户端已断开的请求没有完成记录，数组为空）：

```json
[]
```

### 3.2 修复后：约 0.8s 返回 504 + 结构化错误（表锁仍被持有）

```json
{
  "http_status": 504,
  "elapsed_ms": 813.1,
  "request_id": "req_992fefaf48cc",
  "body": {
    "ok": false,
    "request_id": "req_992fefaf48cc",
    "error": {
      "code": "MYSQL_TIMEOUT",
      "message": "MySQL 查询超过 800 ms 未响应，请稍后重试",
      "retryable": true,
      "details": {
        "timeout_ms": 800,
        "driver_code": "PROTOCOL_SEQUENCE_TIMEOUT"
      }
    }
  }
}
```

- 同一 `request_id` 的应用日志（错误日志 + 访问日志）：

```json
[
  {
    "ts": "2026-12-15T19:02:07.152Z",
    "level": "error",
    "event": "request_failed",
    "request_id": "req_992fefaf48cc",
    "code": "MYSQL_TIMEOUT",
    "status": 504,
    "message": "MySQL 查询超过 800 ms 未响应，请稍后重试"
  },
  {
    "ts": "2026-12-15T19:02:07.153Z",
    "level": "info",
    "event": "request",
    "request_id": "req_992fefaf48cc",
    "method": "GET",
    "path": "/api/trips",
    "status": 504,
    "duration_ms": 811.58
  }
]
```

### 3.3 对照：MySQL 端口不可达返回 503（不是 504）

```json
{
  "http_status": 503,
  "elapsed_ms": 4.5,
  "request_id": "req_79174e705049",
  "body": {
    "ok": false,
    "request_id": "req_79174e705049",
    "error": {
      "code": "MYSQL_UNAVAILABLE",
      "message": "MySQL 暂不可用，请稍后重试",
      "retryable": true,
      "details": {
        "driver_code": "ECONNREFUSED"
      }
    }
  }
}
```

```json
[
  {
    "ts": "2026-12-15T19:02:08.584Z",
    "level": "error",
    "event": "request_failed",
    "request_id": "req_79174e705049",
    "code": "MYSQL_UNAVAILABLE",
    "status": 503,
    "message": "MySQL 暂不可用，请稍后重试"
  },
  {
    "ts": "2026-12-15T19:02:08.585Z",
    "level": "info",
    "event": "request",
    "request_id": "req_79174e705049",
    "method": "GET",
    "path": "/api/trips",
    "status": 503,
    "duration_ms": 2.58
  }
]
```

## 4. 结论（可直接引用）

- **暴露问题**：MySQL 查询缺少超时保护；真实表锁阻塞下，客户端等待 2500ms 超时中止仍未收到响应（修复前对照），且该客户端已断开的请求没有产生完成日志。
- **改动**：为所有业务 SQL 增加 `timeout` 参数（默认 3000ms，本次实测 800ms），并将驱动超时映射为 504 `MYSQL_TIMEOUT`、连接不可用映射为 503 `MYSQL_UNAVAILABLE`，错误响应带 `request_id` 且写入 `app.log`。
- **结果**：同样表锁阻塞下，813.1ms 返回 HTTP 504 / `MYSQL_TIMEOUT`；解锁后 `/api/health` 200，随即正常 trips 请求 200（4.5ms、20 条）；端口不可达时 4.5ms 返回 503 `MYSQL_UNAVAILABLE`。
- **下一步**：mysql2 的 query timeout 是客户端不再等待，并不会自动取消 MySQL 服务端仍在执行的语句；生产可结合 `MAX_EXECUTION_TIME`、`KILL QUERY`、缩短事务与锁等待、连接池隔离，避免超时后服务端慢查询继续占用资源。

## 5. 边界与真实性说明

- 表锁由测试脚本通过真实 MySQL `LOCK TABLES` 持有，客户端使用 Node `fetch`；修复前后分别拉起独立临时 API 进程（端口 3014/3015/3016），连接同一套 MySQL 8 / Redis 7，不修改运行中容器。
- 测试阈值 800ms 小于生产默认 3000ms，仅用于缩短实验等待；默认值与容器环境变量见 `.env.example` 与 `docker-compose.yml`。
- 单机 Docker Desktop 回环、合成种子数据、单请求锁等待；不代表生产高并发或真实慢查询分布。
- 若修复后未返回 504、耗时异常或解锁后服务未恢复，脚本以非零退出码结束，不隐藏失败。

## 6. 复现

```bash
docker compose up -d          # 确保 MySQL/Redis/API 运行
npm run incident:mysql        # 重新执行三组实验并重写本文件
```

## 7. 机器可读摘要

```json
{
  "generated_at": "2026-12-15T19:02:02.114Z",
  "query_timeout_ms": 800,
  "default_query_timeout_ms": 3000,
  "client_abort_ms": 2500,
  "baseline": {
    "got_response": false,
    "http_status": null,
    "elapsed_ms": 2511.4,
    "error_name": "TimeoutError",
    "health_after_unlock_status": 200,
    "server_log_statuses": []
  },
  "fixed": {
    "got_response": true,
    "http_status": 504,
    "elapsed_ms": 813.1,
    "request_id": "req_992fefaf48cc",
    "error_code": "MYSQL_TIMEOUT",
    "message": "MySQL 查询超过 800 ms 未响应，请稍后重试",
    "log_statuses": [
      {
        "event": "request_failed",
        "status": 504,
        "code": "MYSQL_TIMEOUT",
        "duration_ms": null
      },
      {
        "event": "request",
        "status": 504,
        "code": null,
        "duration_ms": 811.58
      }
    ],
    "health_after_unlock_status": 200,
    "recovery_trips_status": 200,
    "recovery_trips_ms": 4.5,
    "recovery_rows": 20
  },
  "unavailable": {
    "http_status": 503,
    "elapsed_ms": 4.5,
    "request_id": "req_79174e705049",
    "error_code": "MYSQL_UNAVAILABLE",
    "health_status": 503,
    "health_db_status": "error"
  },
  "checks": {
    "baseline_client_timed_out_without_response": true,
    "baseline_recovers_after_unlock": true,
    "fixed_returns_504": true,
    "fixed_error_code_mysql_timeout": true,
    "fixed_within_timeout_window": true,
    "fixed_error_details_timeout_ms": true,
    "fixed_logs_same_request_id_and_504": true,
    "fixed_service_recovers": true,
    "unavailable_returns_503_mysql_unavailable": true
  },
  "pass": true
}
```
