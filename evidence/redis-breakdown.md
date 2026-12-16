# Redis 热 key 击穿（cache breakdown）实测：无保护 vs single-flight

> 由 `npm run bench:redis` 在 2026-12-15T19:01:26.406Z 真实执行并自动写入本文件。
> 所有数字来自本次脚本实际发出的 HTTP 请求与 MySQL `general_log` 语句级统计，未手工填写或美化。

## 1. 测试设计与复现

- 目标接口：`GET /api/trips?route_id=7&date=2026-12-20&limit=20`；缓存 key：`trips:7:2026-12-20:20`（TTL 60s）。
- “击穿”场景：热 key 被删除/失效后，上游同时涌入大量请求；若没有回源合并，每个请求都会各自查询 MySQL。
- 放大手段：每轮开始前 `DEL` 该 key，并对 MySQL 执行真实表锁 `LOCK TABLES trips WRITE, shuttle_routes READ` 并保持 800 ms，使所有并发请求都落在“缓存未回填”的窗口内；随后解锁让真实 SQL 执行完。
- 并发与样本：每轮同时发起 100 个 HTTP 请求（Node `fetch` + `Promise.all`），共 5 轮；两种模式各 500 个请求。
- 两种模式分别拉起临时 API 进程（同一份代码、同一 MySQL 8 / Redis 7）：`CACHE_COALESCE=0` 关闭合并（修复前行为），`CACHE_COALESCE=1` 开启 single-flight（修复后行为）。
- MySQL 实际执行次数：每轮开启 `general_log`（TABLE 输出）并在轮后统计 `mysql.general_log` 中满足 `AS route_name` 且 `FROM trips t` 的 Query 条数（语句级、独立于响应头，直接反映数据库真实执行次数）；`X-Cache: MISS` 表示请求进入了回源路径。
- 复现：`docker compose up -d` → `npm run bench:redis`（会临时占用本机端口 3012/3013，脚本结束即关闭）。

## 2. 结果总表

| 模式 | 请求数 | HTTP 状态 | X-Cache 分布 | MySQL 实际执行 trips 查询 | 平均每轮 DB 查询 | HTTP 中位 ms | HTTP P95 ms | HTTP 最大 ms |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 无保护（CACHE_COALESCE=0） | 500 | {"200":500} | {"MISS":500} | 500 | 100 | 838.14 | 858.15 | 862.98 |
| 单飞保护（CACHE_COALESCE=1） | 500 | {"200":500} | {"MISS":5,"COALESCED":495} | 5 | 1 | 824.25 | 835.76 | 840.23 |

## 3. 逐轮明细

| 模式 | 轮次 | 总耗时 ms | DB 查询数 | X-Cache 分布 | 中位 ms | P95 ms | 最大 ms | 轮后缓存 TTL s | 全部 200 且 20 条 | 唯一 request_id 数 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: |
| unprotected | 1 | 880.1 | 100 | {"MISS":100} | 850.93 | 862.41 | 862.98 | 60 | 是 | 100 |
| unprotected | 2 | 864.3 | 100 | {"MISS":100} | 838.6 | 855.43 | 856.21 | 60 | 是 | 100 |
| unprotected | 3 | 864.9 | 100 | {"MISS":100} | 844.18 | 855.78 | 857.91 | 60 | 是 | 100 |
| unprotected | 4 | 846.8 | 100 | {"MISS":100} | 824.02 | 839 | 839.62 | 60 | 是 | 100 |
| unprotected | 5 | 855 | 100 | {"MISS":100} | 832.55 | 847.23 | 848.41 | 60 | 是 | 100 |
| coalesced | 1 | 838 | 1 | {"MISS":1,"COALESCED":99} | 822.32 | 826.66 | 827.12 | 60 | 是 | 100 |
| coalesced | 2 | 840.8 | 1 | {"MISS":1,"COALESCED":99} | 826.2 | 830.76 | 831.27 | 60 | 是 | 100 |
| coalesced | 3 | 842.2 | 1 | {"MISS":1,"COALESCED":99} | 824.53 | 833.89 | 834.52 | 60 | 是 | 100 |
| coalesced | 4 | 848.7 | 1 | {"MISS":1,"COALESCED":99} | 832.48 | 839.59 | 840.23 | 60 | 是 | 100 |
| coalesced | 5 | 832.1 | 1 | {"MISS":1,"COALESCED":99} | 815.68 | 821.47 | 822.31 | 60 | 是 | 100 |

## 4. 结论（可直接引用）

- **暴露问题**：热 key 失效瞬间，500 个请求里有 500 个返回 `X-Cache: MISS`，MySQL 实际执行 trips 查询 500 次（平均每轮 100 次），即每个并发请求都独立回源。
- **改了什么**：在 `mysql-api/server.js` 的 trips 查询路径加入进程内 single-flight（`cacheFill.run(cacheKey, loader)`）。同一 key 只有一个 leader 执行 SQL 并回填 Redis，其余并发请求等待同一个 Promise，返回 `X-Cache: COALESCED` 与 `meta.cache="coalesced"`，不访问 MySQL；可用 `CACHE_COALESCE=0` 关闭作对照。
- **改后指标**：MySQL 实际执行 trips 查询由 500 次降至 5 次（-99%）；HTTP 中位耗时 838.14 → 824.25 ms（-1.7%），P95 858.15 → 835.76 ms（-2.6%）。
- **响应分布**：保护模式 500 个请求中，MISS 5 个（每轮 1 个 leader）、COALESCED 495 个、HIT 0 个；全部 HTTP 200、返回 20 条班次且 request_id 唯一。
- **下一步**：当前 single-flight 是单进程内存 Map，多副本部署时每个实例仍会有 1 次回源，需改为 Redis 分布式锁或 `SET NX PX` 互斥；可进一步增加逻辑过期/后台刷新，避免热点 key 过期时首个请求等待回源。

## 5. 边界与真实性说明

- 单机 Windows + Docker Desktop，MySQL/Redis 通过本机映射端口（3307/6380）访问；合成种子数据，顺序/并发均为本机回环，不代表生产高并发。
- 表锁保持 800 ms 是为了放大“热 key 失效 + 源库变慢”的并发窗口，让无保护模式的击穿现象稳定复现；它属于受控实验条件，不是正常请求延迟。
- `general_log` 的开关、清空与计数需要 MySQL root 连接，仅用于测试脚本；API 运行仍使用普通业务账号 `zhanglv`。开启日志表会带来少量写入开销，两种模式在相同条件下测量；`performance_schema` digest 在预实验中出现偶发少计 1 条，故未作为最终口径。
- 若任一轮出现非 200、数据条数不符或 request_id 重复，脚本会在 `checks` 中标记为 false 并以非零退出码结束，不会把失败结果包装成通过。

## 6. 机器可读摘要

```json
{
  "generated_at": "2026-12-15T19:01:26.406Z",
  "concurrency": 100,
  "rounds": 5,
  "lock_hold_ms": 800,
  "cache_key": "trips:7:2026-12-20:20",
  "modes": [
    {
      "id": "unprotected",
      "cache_coalesce": "0",
      "requests": 500,
      "status_counts": {
        "200": 500
      },
      "x_cache": {
        "MISS": 500
      },
      "db_selects_total": 500,
      "db_selects_per_round": 100,
      "latency_ms": {
        "n": 500,
        "min": 811.81,
        "median": 838.14,
        "p95": 858.15,
        "max": 862.98,
        "mean": 838.11
      },
      "checks": {
        "all_200_and_rows": true,
        "unique_request_ids": true
      }
    },
    {
      "id": "coalesced",
      "cache_coalesce": "1",
      "requests": 500,
      "status_counts": {
        "200": 500
      },
      "x_cache": {
        "MISS": 5,
        "COALESCED": 495
      },
      "db_selects_total": 5,
      "db_selects_per_round": 1,
      "latency_ms": {
        "n": 500,
        "min": 809.34,
        "median": 824.25,
        "p95": 835.76,
        "max": 840.23,
        "mean": 824.4
      },
      "checks": {
        "all_200_and_rows": true,
        "unique_request_ids": true
      }
    }
  ],
  "comparison": {
    "db_selects_reduction_pct": 99,
    "median_latency_reduction_pct": 1.7,
    "p95_latency_reduction_pct": 2.6
  }
}
```
