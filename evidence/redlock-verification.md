# Redlock 实测：3 个独立 Redis 主节点下，容忍 1 个节点故障、多数派失联时降级

> 由 `npm run exp:redlock` 在 2026-12-16T04:48:00.669Z 真实执行并自动写入本文件；原始数据见 `evidence/raw/redlock-verification.json`。
> 3 个独立 `redis:7-alpine` 临时容器（无主从复制）、2 个真实 API 进程；MySQL 表锁放大回源窗口，`general_log` 统计真实 trips SELECT 次数。

## 1. 测试设计

- 节点：`node1=127.0.0.1:6393`（同时作为业务缓存 `REDIS_URL`）、`node2=6394`、`node3=6395`；三个都是独立 Redis 主节点，无复制关系。
- 锁实现：`mysql-api/lib/redlock.js`（`createRedlock`：向 3 个节点 `SET key token NX PX ttl`，成功数 ≥ quorum=2 且剩余有效期 > 0 才算加锁成功；失败时回滚已写入的部分锁；多节点可用性不足时抛 `REDIS_UNAVAILABLE`）。
- API 配置：`CACHE_DISTRIBUTED_LOCK=1`、`CACHE_LOCK_BACKEND=redlock`、`CACHE_REDLOCK_URLS=redis://127.0.0.1:6393,redis://127.0.0.1:6394,redis://127.0.0.1:6395`；锁参数 `TTL=9000ms`、`WAIT=7000ms`、`MYSQL_QUERY_TIMEOUT_MS=5000`。
- 每场景 10 并发（两个实例交替各 5 个），先 `LOCK TABLES trips WRITE, shuttle_routes READ` 保持约 800 ms 放大“leader 已持锁、缓存未回填”窗口，再解锁；用 root `general_log(TABLE)` 统计 trips SELECT 次数。
- 场景顺序：`3/3 节点存活` → 停 `node3` 后 `2/3 节点存活` → 再停 `node2` 后 `1/3 节点存活`（只剩同时承载缓存的 node1）。每个场景结束后检查存活节点锁键残留并统计 API 日志事件增量。

## 2. 结果总表

| 场景 | 存活节点 | 请求数 | HTTP 200 / 20 条 | X-Cache（MISS / LOCK_WAIT / COALESCED） | MySQL trips 查询 | meta.singleflight 分布 | 结论 |
| --- | --- | ---: | --- | --- | ---: | --- | --- |
| 3/3 全存活 | 3/3 | 10 | 10 / 10 | 1 / 9 / 0 | **1** | redis_lock:10 | Redlock 正常：仅 1 个 leader 回源 |
| 2/3（停 node3） | 2/3 | 10 | 10 / 10 | 1 / 9 / 0 | **1** | redis_lock:10 | 仍达多数派：1 个 leader 回源，容忍 1 节点故障 |
| 1/3（再停 node2） | 1/3 | 10 | 10 / 10 | 2 / 0 / 8 | **2** | none:10 | 无多数派：降级进程内 single-flight，两实例各 1 次回源 |

补充核对：

| 场景 | `cache_lock_unavailable` 日志增量 | `cache_lock_timeout` 增量 | `redlock_node_error` 增量 | `cache_fill_failed` 增量 | 存活节点锁残留 |
| --- | ---: | ---: | ---: | ---: | --- |
| 3/3 | 0 | 0 | 0 | 0 | node1=null, node2=null, node3=null |
| 2/3 | 0 | 0 | 2 | 0 | node1=null, node2=null |
| 1/3 | 10 | 0 | 2 | 0 | node1=null |

## 3. 解读

1. **3/3 与 2/3 都有保护**：3 节点全存活时 10 并发只产生 1 个 leader、1 次 MySQL 查询；停掉 node3 后，剩余 2 节点仍满足 quorum=2，结果仍是 **1 个 leader、1 次 DB 查询**、9 个 `LOCK_WAIT`，且没有 `cache_lock_unavailable` 日志。
2. **1/3 时失去保护但不把请求挂死**：再停 node2 后仅剩 1 个节点，Redlock 无法凑够多数派，所有请求抛 `CACHE_LOCK_UNAVAILABLE` 并记录 `cache_lock_unavailable`（增量 10），API 按设计降级到进程内 single-flight：两个实例各自产生 1 个 leader，合计 **2 个 MISS + 8 个 COALESCED、2 次 trips 查询**，所有请求仍返回 HTTP 200 与 20 条数据。
3. **Redlock 解决的是单节点/单主故障容忍，不是无限容错**：3 节点只能容忍 1 个节点不可用；多数派失联时本实现选择“降级保可用”（回源次数放大但接口不失败），若业务要求此时 fail-closed 或继续强互斥，需在调用方另行处理（例如返回 503 或接数据库/fencing 校验）。
4. **与主从切换的对比**：`evidence/redis-lock-failover.md` 证明单实例/主从锁在异步复制窗口内主库故障时会丢锁（2 个 leader）；Redlock 用多个独立主节点多数派降低对单个主节点的依赖，但仍有经典边界——时钟漂移、GC/进程停顿超过锁有效期时可能双持锁，写路径应叠加 fencing token；且若 Redlock 的“节点”本身仍是异步主从，每个节点的故障切换窗口仍可能影响多数派结果。
5. **对当前读路径的建议**：若只是减少同一热 key 的重复回源、丢锁最多多查一次 MySQL，单实例 Redis 锁 + 降级已够用（当前默认）；若团队希望 Redis 单节点故障时仍保持回源合并，则启用 `CACHE_LOCK_BACKEND=redlock` 并部署 ≥3 个独立 Redis 主节点（奇数个），同时把多数派失联时的降级/告警纳入监控。

## 4. 边界与未覆盖项

- 单机 Docker Desktop 回环、3 个容器共享 CPU；并发 10、表锁 800 ms 为受控参数，不代表生产 QPS 与网络时延。
- 节点下线用 `docker rm -f` 直接移除容器（立即断连、内存数据丢失）；未验证节点重启后锁残留（TTL 内可能残留，token 比较释放不会误删）与网络分区恢复场景。
- 未模拟时钟跳变、GC 停顿、锁续期；Redlock 的有效期扣除了 `clockDriftFactor=0.01`（90ms）的漂移余量，但没有真实时钟故障注入。
- 缓存数据仍在 node1（与锁节点之一同机）；1/3 场景下 node1 存活所以缓存读写正常；若 node1 单独故障，则缓存与多数派同时不可用，属于另一类故障组合，未单列。
- 引擎的 `CACHE_LOCK_BACKEND=redlock` 要求至少 3 个 URL；当前 Compose 默认仍是单实例 `redis` 后端，不改变生产默认。

## 5. 复现

```bash
npm test                  # 含 tests/redlock.test.js
npm run exp:redlock
```

## 6. 机器可读摘要

```json
{
  "generated_at": "2026-12-16T04:48:00.669Z",
  "concurrency": 10,
  "hold_ms": 800,
  "nodes": [
    {
      "name": "node1",
      "port": 6393,
      "role": "master"
    },
    {
      "name": "node2",
      "port": 6394,
      "role": "master"
    },
    {
      "name": "node3",
      "port": 6395,
      "role": "master"
    }
  ],
  "quorum": 2,
  "scenarios": {
    "all_three": {
      "summary": {
        "total": 10,
        "http_200": 10,
        "rows_expected": 10,
        "unique_request_ids": 10,
        "x_cache": {
          "HIT": 0,
          "MISS": 1,
          "LOCK_WAIT": 9,
          "COALESCED": 0,
          "BYPASS": 0,
          "OTHER": 0
        },
        "singleflight": {
          "redis_lock": 10
        },
        "latency_ms": {
          "n": 10,
          "min": 815,
          "median": 842,
          "p95": 857,
          "max": 857,
          "mean": 836.2
        },
        "errors": 0,
        "error_codes": []
      },
      "db_trips_queries": 1,
      "log_event_deltas": {
        "cache_lock_unavailable": 0,
        "cache_lock_timeout": 0,
        "redlock_node_error": 0,
        "cache_fill_failed": 0
      },
      "residue_after": {
        "node1": null,
        "node2": null,
        "node3": null
      }
    },
    "two_of_three": {
      "summary": {
        "total": 10,
        "http_200": 10,
        "rows_expected": 10,
        "unique_request_ids": 10,
        "x_cache": {
          "HIT": 0,
          "MISS": 1,
          "LOCK_WAIT": 9,
          "COALESCED": 0,
          "BYPASS": 0,
          "OTHER": 0
        },
        "singleflight": {
          "redis_lock": 10
        },
        "latency_ms": {
          "n": 10,
          "min": 818,
          "median": 832,
          "p95": 878,
          "max": 878,
          "mean": 837.5
        },
        "errors": 0,
        "error_codes": []
      },
      "db_trips_queries": 1,
      "log_event_deltas": {
        "cache_lock_unavailable": 0,
        "cache_lock_timeout": 0,
        "redlock_node_error": 2,
        "cache_fill_failed": 0
      },
      "residue_after": {
        "node1": null,
        "node2": null
      }
    },
    "one_of_three": {
      "summary": {
        "total": 10,
        "http_200": 10,
        "rows_expected": 10,
        "unique_request_ids": 10,
        "x_cache": {
          "HIT": 0,
          "MISS": 2,
          "LOCK_WAIT": 0,
          "COALESCED": 8,
          "BYPASS": 0,
          "OTHER": 0
        },
        "singleflight": {
          "none": 10
        },
        "latency_ms": {
          "n": 10,
          "min": 811,
          "median": 812,
          "p95": 813,
          "max": 813,
          "mean": 811.7
        },
        "errors": 0,
        "error_codes": []
      },
      "db_trips_queries": 2,
      "log_event_deltas": {
        "cache_lock_unavailable": 10,
        "cache_lock_timeout": 0,
        "redlock_node_error": 2,
        "cache_fill_failed": 0
      },
      "residue_after": {
        "node1": null
      }
    }
  },
  "checks": {
    "three_of_three_all_http_200": true,
    "three_of_three_all_rows_20": true,
    "three_of_three_unique_request_ids": true,
    "three_of_three_single_leader_one_db_query": true,
    "three_of_three_followers_lock_wait": true,
    "three_of_three_no_lock_residue": true,
    "two_of_three_all_http_200": true,
    "two_of_three_all_rows_20": true,
    "two_of_three_unique_request_ids": true,
    "two_of_three_still_single_leader_one_db_query": true,
    "two_of_three_followers_lock_wait": true,
    "two_of_three_no_unavailable_logs": true,
    "two_of_three_no_timeout_logs": true,
    "two_of_three_no_lock_residue_alive": true,
    "one_of_three_all_http_200": true,
    "one_of_three_all_rows_20": true,
    "one_of_three_unique_request_ids": true,
    "one_of_three_degrades_to_local_leaders": true,
    "one_of_three_unavailable_logged": true,
    "one_of_three_no_local_lock_meta": true,
    "one_of_three_no_lock_residue_alive": true,
    "general_log_equals_miss_3of3": true,
    "general_log_equals_miss_2of3": true,
    "general_log_equals_miss_1of3": true
  },
  "expectations": {
    "redlock_works_with_all_nodes": true,
    "redlock_tolerates_one_node_down": true,
    "redlock_loses_protection_without_quorum": true,
    "degradation_keeps_availability": true
  },
  "pass": true
}
```
