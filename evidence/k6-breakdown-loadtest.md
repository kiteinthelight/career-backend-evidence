# k6 长时间压测：热 key 反复过期时击穿是否放大（单实例 / 双实例 / Redis 分布式锁）

> 由 `npm run bench:k6` 在 2026-12-16T04:17:48.822Z 真实执行并自动写入本文件；k6 版本：`k6.exe v2.4.0 (commit/dd9395906d, go1.26.11, windows/amd64)`。
> 请求数、延迟、失败率取自 k6 `--summary-export`；MySQL 实际查询次数与时间戳取自 MySQL `general_log` 语句级记录，未手工填写或美化。

## 1. 测试设计与复现

- 目标接口：`GET /api/trips?route_id=7&date=2026-12-20&limit=20`；热 key：`trips:7:2026-12-20:20`；实验将 `CACHE_TTL_SECONDS` 缩短为 **3s**（生产默认 60s），让 90s 的持续压测内出现约 30 次自然过期，用受控短 TTL 替代等待 60s 的长时间观察。
- 负载：k6 `constant-vus`，**50 个 VU** 无 sleep 持续循环请求同一热 key，时长 **90s**；每个 VU 固定打到某一个实例（双实例时按 VU 轮转，各 50%）。
- 4 种部署形态（同一份代码、同一 MySQL 8 / Redis 7，分别以临时 Node 进程启动）：

| 模式 | 实例数 | 缓存合并方式 | 环境变量 |
| --- | ---: | --- | --- |
| `single-unprotected` | 1 | 无（每个请求各自回源） | `CACHE_COALESCE=0` |
| `single-process` | 1 | 进程内 single-flight（Map 合并 Promise） | `CACHE_COALESCE=1` |
| `two-process` | 2 | 每个进程各自 single-flight | `CACHE_COALESCE=1` |
| `two-redislock` | 2 | Redis 分布式锁单飞（`SET NX PX` + 双重检查 + 轮询缓存） | `CACHE_COALESCE=1` + `CACHE_DISTRIBUTED_LOCK=1` |

- 计量口径：k6 记录每个响应的 `X-Cache`（`HIT` / `MISS` / `COALESCED` / `LOCK_WAIT`）；MySQL 开启 `general_log`（TABLE 输出），筛选 trips 查询的 `event_time`，相邻查询间隔 **> 500ms** 记为一次新的“过期回源波次”，统计每波 DB 查询数（均值/P95/最大）与每秒 DB 查询峰值。由于 TTL=3s，波次间隔约 3s，远大于同波内的查询间隔，聚类稳定。
- 与 `bench:redis` 的区别：`bench:redis` 用真实表锁保持 800ms 放大单次击穿窗口；本次 k6 压测**不加任何表锁或人为延迟**，靠真实并发与自然 TTL 过期观察长时间运行下的行为。
- 复现：`docker compose up -d` → 安装 k6 到 `.tools/k6/k6-v2.4.0-windows-amd64/k6.exe`（或设置 `K6_BIN`）→ `npm run bench:k6`；可用 `K6_DURATION` / `K6_VUS` / `K6_TTL_SECONDS` / `K6_MODES` 覆盖参数。

## 2. 结果总表

| 模式 | 实例 | 请求数 | RPS | X-Cache HIT | MISS | COALESCED / LOCK_WAIT | MySQL trips 查询 | 回源波次（过期次数） | 每波 DB 查询 均值 | P95 | 最大 | 每秒 DB 峰值 | HTTP 中位 ms | P95 ms | P99 ms | 失败率 | check 通过率 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `single-unprotected` | 1 | 434475 | 4827.5 | 432975 | 1500 | COALESCED 0 / LOCK_WAIT 0 | 1500 | 30 | 50 | 50 | 50 | 50 | 9.85 | 12.39 | 15.06 | 0% | 100% |
| `single-process` | 1 | 432709 | 4807.9 | 431209 | 30 | COALESCED 1470 / LOCK_WAIT 0 | 30 | 30 | 1 | 1 | 1 | 1 | 9.99 | 12.36 | 14.21 | 0% | 100% |
| `two-process` | 2 | 683192 | 7591 | 681840 | 57 | COALESCED 1295 / LOCK_WAIT 0 | 57 | 30 | 1.9 | 2 | 2 | 2 | 6.16 | 8.72 | 10.6 | 0% | 100% |
| `two-redislock` | 2 | 738364 | 8204 | 736913 | 30 | COALESCED 0 / LOCK_WAIT 1421 | 30 | 30 | 1 | 1 | 1 | 1 | 5.68 | 7.78 | 9.39 | 0% | 100% |

说明：`MISS` 是实际执行 MySQL trips 查询的请求数（每个 MISS 恰好 1 次 SQL，已用 `general_log` 核对）；`COALESCED` 为进程内 single-flight 的等待共享请求；`LOCK_WAIT` 为跨实例等待 Redis 锁持有者回填缓存后返回的请求。

## 3. 观察与结论（按本次实测数据生成）

- **无保护会放大**：单实例无保护时，每次热 key 过期（共 30 波）平均触发 **50** 次 MySQL trips 查询，P95 **50**、单波最大 **50**、每秒 DB 查询峰值 **50**。总请求 434475 中有 1500 次 MISS（0.3%），即约 1500/30 ≈ 50 次 DB 查询/过期；其余为 HIT。波峰大小与过期瞬间的在途并发（50 VU）同量级，说明击穿不是固定 1 次，而是随并发放大。
- **单实例进程内 single-flight**：每波 DB 查询均值 **1**、最大 **1**，总 DB 查询由 1500 降至 30（-98%）；响应为 MISS 30 / COALESCED 1470 / HIT 431209。
- **双实例仅靠进程内 single-flight 会按副本数放大**：每波 DB 查询均值 **1.9**、最大 **2**（单实例为 1）；每个进程各自选出一个 leader 回源，跨进程没有互斥。
- **双实例 + Redis 分布式锁**：每波 DB 查询均值 **1**、最大 **1**，总 DB 查询 **30**（相对双实例进程内方案 57）；响应为 MISS 30 / LOCK_WAIT 1421 / HIT 736913。压测结束后未发现锁键残留。
- **延迟与正确性**：各模式失败率 single-unprotected=0%、single-process=0%、two-process=0%、two-redislock=0%，check 通过率均为 single-unprotected=100%、single-process=100%、two-process=100%、two-redislock=100%，异常响应数 single-unprotected=0、single-process=0、two-process=0、two-redislock=0。延迟分位见上表；总 RPS 受单机 k6 与 API 共享 CPU、连接池（默认 10）影响。
- **实现对应关系**：进程内 single-flight 在 `mysql-api/cache.js`（`createSingleFlight`）；Redis 分布式锁在 `mysql-api/lib/singleflight-lock.js`（`runWithRedisLock`）与 `mysql-api/cache.js`（`acquireLock`/`releaseLock`，Lua 比较 token 后删除）；`mysql-api/server.js` 在 `CACHE_DISTRIBUTED_LOCK=1` 时优先走锁路径，超时/Redis 不可用会记录日志并降级到进程内 single-flight。设计说明见 `evidence/redis-distributed-lock-design.md`。
- **实现边界**：`LOCK_WAIT` 响应不回源、直接返回 leader 已回填到 Redis 的缓存体（`db_ms=0`、`coalesced_to=leader request_id`）；若锁持有者崩溃，锁在 `CACHE_LOCK_TTL_MS`（实验 4000ms）后自动释放；等待者超过 `CACHE_LOCK_WAIT_MS`（1500ms）仍在等则记录 `cache_lock_timeout` 并回退到进程内 single-flight，不会无限挂起。

## 4. 边界与真实性说明

- 单机 Windows + Docker Desktop 回环：k6、API 进程、MySQL、Redis 共享同一台机器 CPU；合成种子数据（240000 班次）；结果不代表生产网络、机器规格或真实流量模型。
- TTL=3s 与 50 VU 无 sleep 循环是为在 90s 内稳定复现“多次过期 + 高并发”并控制总时长，属受控实验参数，不是生产配置（生产默认 TTL 60s）。
- 每波 DB 查询数取决于过期瞬间同时在途的请求数与连接池大小（MySQL 连接池默认 10）；生产中并发更高或更慢的查询会进一步放大单波回源数。
- Redis 锁方案补充验证（2026-12-16 追加）：主从切换见 `evidence/redis-lock-failover.md`（异步复制窗口内主库故障会丢锁，同波 2 次回源；锁已复制时切换存活），Redlock 3 节点见 `evidence/redlock-verification.md`（2/3 存活仍 1 次回源，1/3 降级）；锁 TTL 与查询超时需满足 `CACHE_LOCK_TTL_MS > MYSQL_QUERY_TIMEOUT_MS` 并留余量。
- 脚本核对项（checks）包括：每个模式的 X-Cache 计数之和等于 `http_reqs`、异常响应数为 0、`general_log` 实际 trips 查询数等于 `MISS` 数、开启锁的模式结束后锁键无残留；任一项不符会标记为 false 并以非零退出码结束。

## 5. 逐模式明细（前 5 大回源波次）

| 模式 | 波次序号 | 首次查询时间（UTC） | 该波 DB 查询数 | 波内时间跨度 ms |
| --- | ---: | --- | ---: | ---: |
| `single-unprotected` | 1 | 2026-12-16T04:17:49.914Z | 50 | 36 |
| `single-unprotected` | 2 | 2026-12-16T04:17:52.969Z | 50 | 13 |
| `single-unprotected` | 3 | 2026-12-16T04:17:55.991Z | 50 | 13 |
| `single-unprotected` | 4 | 2026-12-16T04:17:59.018Z | 50 | 13 |
| `single-unprotected` | 5 | 2026-12-16T04:18:02.042Z | 50 | 12 |
| `single-process` | 1 | 2026-12-16T04:19:22.601Z | 1 | 0 |
| `single-process` | 2 | 2026-12-16T04:19:25.614Z | 1 | 0 |
| `single-process` | 3 | 2026-12-16T04:19:28.627Z | 1 | 0 |
| `single-process` | 4 | 2026-12-16T04:19:31.640Z | 1 | 0 |
| `single-process` | 5 | 2026-12-16T04:19:34.651Z | 1 | 0 |
| `two-process` | 1 | 2026-12-16T04:20:54.751Z | 2 | 0 |
| `two-process` | 3 | 2026-12-16T04:21:00.767Z | 2 | 1 |
| `two-process` | 4 | 2026-12-16T04:21:03.772Z | 2 | 1 |
| `two-process` | 5 | 2026-12-16T04:21:06.781Z | 2 | 0 |
| `two-process` | 6 | 2026-12-16T04:21:09.787Z | 2 | 0 |
| `two-redislock` | 1 | 2026-12-16T04:22:27.599Z | 1 | 0 |
| `two-redislock` | 2 | 2026-12-16T04:22:30.611Z | 1 | 0 |
| `two-redislock` | 3 | 2026-12-16T04:22:33.617Z | 1 | 0 |
| `two-redislock` | 4 | 2026-12-16T04:22:36.627Z | 1 | 0 |
| `two-redislock` | 5 | 2026-12-16T04:22:39.632Z | 1 | 0 |

## 6. 机器可读摘要

```json
{
  "generated_at": "2026-12-16T04:17:48.822Z",
  "k6_version": "k6.exe v2.4.0 (commit/dd9395906d, go1.26.11, windows/amd64)",
  "duration": "90s",
  "vus": 50,
  "ttl_seconds": 3,
  "cache_key": "trips:7:2026-12-20:20",
  "episode_gap_ms": 500,
  "modes": [
    {
      "id": "single-unprotected",
      "instances": 1,
      "http_reqs": 434475,
      "rps": 4827.5,
      "x_cache": {
        "HIT": 432975,
        "MISS": 1500,
        "COALESCED": 0,
        "LOCK_WAIT": 0,
        "OTHER": 0
      },
      "db_selects_total": 1500,
      "episodes": 30,
      "db_per_episode": {
        "mean": 50,
        "median": 50,
        "p95": 50,
        "max": 50,
        "min": 50
      },
      "db_per_second_peak": 50,
      "latency_ms": {
        "min": 2.6085,
        "median": 9.8529,
        "avg": 10.240514030035985,
        "p95": 12.3898,
        "p99": 15.055268000000018,
        "max": 63.2813
      },
      "http_req_failed_rate": 0,
      "checks_rate": 1,
      "bad_responses": 0,
      "lock_key_residue": null,
      "raw_stdout": "evidence/raw/k6-single-unprotected.stdout.txt",
      "summary_json": "evidence/raw/k6-single-unprotected.summary.json"
    },
    {
      "id": "single-process",
      "instances": 1,
      "http_reqs": 432709,
      "rps": 4807.9,
      "x_cache": {
        "HIT": 431209,
        "MISS": 30,
        "COALESCED": 1470,
        "LOCK_WAIT": 0,
        "OTHER": 0
      },
      "db_selects_total": 30,
      "episodes": 30,
      "db_per_episode": {
        "mean": 1,
        "median": 1,
        "p95": 1,
        "max": 1,
        "min": 1
      },
      "db_per_second_peak": 1,
      "latency_ms": {
        "min": 6.3802,
        "median": 9.9912,
        "avg": 10.280921388970821,
        "p95": 12.3649,
        "p99": 14.2124,
        "max": 46.07
      },
      "http_req_failed_rate": 0,
      "checks_rate": 1,
      "bad_responses": 0,
      "lock_key_residue": null,
      "raw_stdout": "evidence/raw/k6-single-process.stdout.txt",
      "summary_json": "evidence/raw/k6-single-process.summary.json"
    },
    {
      "id": "two-process",
      "instances": 2,
      "http_reqs": 683192,
      "rps": 7591,
      "x_cache": {
        "HIT": 681840,
        "MISS": 57,
        "COALESCED": 1295,
        "LOCK_WAIT": 0,
        "OTHER": 0
      },
      "db_selects_total": 57,
      "episodes": 30,
      "db_per_episode": {
        "mean": 1.9,
        "median": 2,
        "p95": 2,
        "max": 2,
        "min": 1
      },
      "db_per_second_peak": 2,
      "latency_ms": {
        "min": 1.0694,
        "median": 6.1624,
        "avg": 6.448905685078497,
        "p95": 8.7232,
        "p99": 10.6038,
        "max": 36.8088
      },
      "http_req_failed_rate": 0,
      "checks_rate": 1,
      "bad_responses": 0,
      "lock_key_residue": null,
      "raw_stdout": "evidence/raw/k6-two-process.stdout.txt",
      "summary_json": "evidence/raw/k6-two-process.summary.json"
    },
    {
      "id": "two-redislock",
      "instances": 2,
      "http_reqs": 738364,
      "rps": 8204,
      "x_cache": {
        "HIT": 736913,
        "MISS": 30,
        "COALESCED": 0,
        "LOCK_WAIT": 1421,
        "OTHER": 0
      },
      "db_selects_total": 30,
      "episodes": 30,
      "db_per_episode": {
        "mean": 1,
        "median": 1,
        "p95": 1,
        "max": 1,
        "min": 1
      },
      "db_per_second_peak": 1,
      "latency_ms": {
        "min": 0,
        "median": 5.6845,
        "avg": 5.965355542117476,
        "p95": 7.7802,
        "p99": 9.3882,
        "max": 68.2117
      },
      "http_req_failed_rate": 0,
      "checks_rate": 1,
      "bad_responses": 0,
      "lock_key_residue": null,
      "raw_stdout": "evidence/raw/k6-two-redislock.stdout.txt",
      "summary_json": "evidence/raw/k6-two-redislock.summary.json"
    }
  ],
  "checks": {
    "single-unprotected_x_cache_sum_equals_requests": true,
    "single-unprotected_no_bad_responses": true,
    "single-unprotected_checks_rate_100pct": true,
    "single-unprotected_db_queries_equal_miss": true,
    "single-unprotected_no_lock_residue": true,
    "single-process_x_cache_sum_equals_requests": true,
    "single-process_no_bad_responses": true,
    "single-process_checks_rate_100pct": true,
    "single-process_db_queries_equal_miss": true,
    "single-process_no_lock_residue": true,
    "two-process_x_cache_sum_equals_requests": true,
    "two-process_no_bad_responses": true,
    "two-process_checks_rate_100pct": true,
    "two-process_db_queries_equal_miss": true,
    "two-process_no_lock_residue": true,
    "two-redislock_x_cache_sum_equals_requests": true,
    "two-redislock_no_bad_responses": true,
    "two-redislock_checks_rate_100pct": true,
    "two-redislock_db_queries_equal_miss": true,
    "two-redislock_no_lock_residue": true
  },
  "expectations": {
    "unprotected_amplifies_per_expiry": true,
    "single_process_one_db_query_per_expiry": true,
    "two_process_has_more_db_queries_than_single": true,
    "two_redislock_one_db_query_per_expiry": true,
    "two_redislock_fewer_db_queries_than_two_process": true
  },
  "pass": true
}
```
