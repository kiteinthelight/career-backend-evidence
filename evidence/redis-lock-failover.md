# Redis 分布式锁主从切换实测：异步复制窗口内主库故障会丢锁（含已复制存活对照）

> 由 `npm run exp:lock-failover` 在 2026-12-16T04:46:35.459Z 真实执行并自动写入本文件；原始数据见 `evidence/raw/redis-lock-failover.json`。
> 全部为临时 Docker 容器（`redis:7-alpine` 真实主从复制）与临时 API 进程；MySQL 表锁用于放大回源窗口，`general_log` 统计真实 trips 查询次数。

## 1. 测试设计

- 拓扑：主库 `P` 容器（宿主端口 6391）+ 从库 `R` 容器（6392，`--replicaof` 真实复制）；API A 连 `P`；基线时 API B 也连 `P`，切换场景改由连 `R` 的 API B 承接新主流量（模拟服务发现切流）。
- 热 key：`trips:7:2026-12-20:20`；锁 key：`lock:sf:trips:7:2026-12-20:20`；锁参数 `CACHE_LOCK_TTL_MS=9000`、`CACHE_LOCK_WAIT_MS=7000`、`MYSQL_QUERY_TIMEOUT_MS=5000`（均通过临时 API 进程环境变量注入，不改运行中容器配置）。
- 并发与窗口：每场景 10 个并发请求；先执行 `LOCK TABLES trips WRITE, shuttle_routes READ` 保持约 800 ms 再 `UNLOCK TABLES`，让拿到锁的 leader 停在 MySQL 查询阶段，放大“锁已持有但缓存未回填”的窗口；随后用 root 连接开启 `general_log(TABLE)`，按语句过滤统计真实 trips SELECT 次数。
- 场景 A（无切换基线）：两个实例都连主库 P，10 并发；预期 1 个 leader（`X-Cache: MISS`）+ 9 个 `LOCK_WAIT` + 1 次 DB 查询。
- 场景 C（锁已复制后再切换）：在主库 `SET lockKey token NX PX 9000`，轮询确认从库已同步到相同 token 后，把从库提升为新主（`REPLICAOF NO ONE`），检查锁键仍在、新主上其他实例 `SET NX` 无法拿到锁；随后恢复主从供场景 B 使用。
- 场景 B（异步复制窗口内主库故障）：先让从库复制断链（`REPLICAOF 127.0.0.1 6398` 模拟复制延迟/网络分区，使随后写入主库的锁不会同步到从库）；A 在 P 上拿到锁并开始回源后，将从库提升为新主并下线旧主；其余 9 个并发请求打到连新主的 API B，观察是否出现双 leader。

## 2. 结果总表

| 场景 | 请求数 | HTTP 200 / 20 条 | X-Cache（MISS / LOCK_WAIT） | MySQL trips 查询 | 结论 |
| --- | ---: | --- | --- | ---: | --- |
| A 无切换基线（共享主库） | 10 | 10 / 10 | 1 / 9 | **1** | 锁正常合并为 1 个 leader |
| B 复制断链窗口内主库故障 | 10 | 10 / 10 | 2 / 8 | **2** | 旧锁随旧主丢失，新主再次放行 leader（同波 2 次回源，数据仍正确） |

场景 C（锁已复制后再切换）：

| 检查项 | 实测 |
| --- | --- |
| 主库 SET NX PX 返回 OK | 是 |
| 从库同步到相同 token | 是（2 ms） |
| 从库提升为新主后锁键仍在 | 是 |
| 新主上另一实例 SET NX 被拒绝 | 是（返回 nil） |
| 恢复主从耗时 | 106 ms |

## 3. 场景 B 关键过程

- 复制断链耗时 1 ms；A 的 leader 在旧主上出现锁键（等待 23 ms）。
- 从库提升后角色：`master`；新主上 `EXISTS lock:sf:trips:7:2026-12-20:20` = **0**（锁键未随复制到达新主）。
- 旧主容器下线（`docker rm -f`）发生在起跑后 673 ms；A 的请求仍返回 200 / MISS / 20 条（回填缓存失败只记录日志，不影响已查出的响应）。
- 9 个 B 请求的 `X-Cache`：`MISS, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT, LOCK_WAIT`；实际 trips 查询 2 次，等于 2 个 leader 各 1 次。

## 4. 结论

1. **正常情况下锁有效**：无切换时，两个实例共享主库，10 并发只产生 1 个 leader、1 次 trips 查询，其余 9 个请求返回 `LOCK_WAIT` 并共享缓存结果。
2. **异步复制窗口内主库故障会丢锁**：若锁写入后尚未同步到从库就发生主库故障/切换，新主没有该锁键，另一个实例可以再次拿到锁。本次受控实验出现 **2 个 leader、2 次 trips 查询**（基线 1 次），所有请求仍返回 HTTP 200 与 20 条正确数据。
3. **锁已复制时切换可存活**：场景 C 表明锁键已同步到从库时，提升后新主仍持有锁，其他实例的 `SET NX` 被拒绝（不会立刻双 leader）；风险集中在“写锁后到复制完成前”的短窗口以及客户端写入被切到新主后的缓存回填路径。
4. **对当前读路径的含义**：本锁只保护“缓存回填回源”，丢锁的后果是多一次 MySQL 查询而不是数据错误；因此单实例 Redis 锁在可接受多查一次的读场景仍可用。若团队不能接受该放大、或要把锁用于写/扣减等强互斥路径，应使用多节点 Redlock/共识系统，并在写路径叠加 fencing token 或数据库层原子校验。
5. **可选缓解**：若仍用单实例/主从 Redis，可在锁写入后等待复制确认（如 Redis `WAIT`）再开始回源，并配合客户端在故障切换后重连新主；但 `WAIT` 只能降低窗口，不能替代 fencing。

## 5. 边界与未覆盖项

- 单机 Docker Desktop 回环；并发固定为 10、表锁保持约 800 ms 是为稳定观测受控参数，不代表生产流量与真实故障时序。
- 场景 B 通过 `REPLICAOF 127.0.0.1 6398` 强制复制断链来模拟“锁写入尚未同步”的窗口，属于真实 Redis 主从拓扑下的受控故障注入，不是随机网络分区；未接入 Sentinel/Cluster 自动切换。
- API 进程固定连接一个 Redis URL，未实现客户端自动切主；场景 B 用连旧主的 A 与连新主的 B 分别代表切换前后的流量，缓存回填在旧主失败只记录 `cache_fill_failed`。
- 实验只证明锁互斥边界与回源次数，不涉及缓存雪崩/穿透、长时高并发下的锁续期或 GC 停顿。

## 6. 复现

```bash
npm run exp:lock-failover
```

## 7. 机器可读摘要

```json
{
  "generated_at": "2026-12-16T04:46:35.459Z",
  "concurrency": 10,
  "hold_ms": 800,
  "baseline": {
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
      "latency_ms": {
        "n": 10,
        "min": 809,
        "median": 835,
        "p95": 853,
        "max": 853,
        "mean": 835.9
      },
      "errors": 0,
      "error_codes": []
    },
    "db_trips_queries": 1,
    "clear": {
      "cleared": true,
      "wait_ms": 1
    }
  },
  "replicated_lock": {
    "name": "replicated-lock-then-promote",
    "set_on_primary": true,
    "replicated_to_replica": true,
    "replicate_ms": 2,
    "survives_after_promote": true,
    "second_acquire_reply": null,
    "second_acquire_blocked": true,
    "restored_replication_ms": 106
  },
  "failover": {
    "replication_link_down_ms": 1,
    "lock_seen_on_old_primary": true,
    "lock_exists_on_promoted_replica": false,
    "old_primary_removed_ms": 673,
    "summary": {
      "total": 10,
      "http_200": 10,
      "rows_expected": 10,
      "unique_request_ids": 10,
      "x_cache": {
        "HIT": 0,
        "MISS": 2,
        "LOCK_WAIT": 8,
        "COALESCED": 0,
        "BYPASS": 0,
        "OTHER": 0
      },
      "latency_ms": {
        "n": 10,
        "min": 195,
        "median": 198,
        "p95": 1628,
        "max": 1628,
        "mean": 345.4
      },
      "errors": 0,
      "error_codes": []
    },
    "db_trips_queries": 2,
    "leader_a": {
      "status": 200,
      "x_cache": "MISS",
      "rows": 20,
      "request_id": "req_b70c00029916",
      "ms": 1628
    },
    "followers_x_cache": [
      "MISS",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT",
      "LOCK_WAIT"
    ]
  },
  "checks": {
    "baseline_all_http_200": true,
    "baseline_all_rows_20": true,
    "baseline_unique_request_ids": true,
    "baseline_single_leader_and_one_db_query": true,
    "baseline_followers_lock_wait": true,
    "replicated_lock_synced_to_replica": true,
    "replicated_lock_survives_promotion": true,
    "failover_all_http_200": true,
    "failover_all_rows_20": true,
    "failover_unique_request_ids": true,
    "failover_lock_missing_on_new_primary": true,
    "failover_two_leaders_two_db_queries": true,
    "failover_followers_shared_on_new_leader": true,
    "general_log_equals_miss_baseline": true,
    "general_log_equals_miss_failover": true
  },
  "expectations": {
    "baseline_one_db_query_per_wave": true,
    "failover_amplifies_db_queries": true,
    "replicated_lock_is_not_lost": true
  },
  "pass": true
}
```
