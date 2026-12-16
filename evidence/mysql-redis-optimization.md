# 真实优化闭环实测：MySQL 复合索引 + Redis 缓存（mysql-redis-optimization）

> 本文由 `scripts/bench-mysql-optimization.js` 在 2026-12-15T18:45:08.849Z 真实运行生成；目标接口 `GET /api/trips?route_id=7&date=2026-12-20&limit=20`（Docker 容器内 Node.js API → MySQL 8.0 → Redis 7）。所有耗时数字来自本次脚本采集，没有手工改写。

## 1. 环境与数据口径

| 项目 | 值 |
| --- | --- |
| 生成时间 | 2026-12-15T18:45:08.849Z |
| 宿主机 | Windows_NT 10.0.26300 / x64，Node v22.23.4，Docker version 29.10.2, build 57d3ebd |
| MySQL | 8.0.46（容器 `zhanglv-mysql`，镜像 mysql:8.0，宿主端口 3307） |
| Redis | 7.4.12（容器 `zhanglv-redis`，镜像 redis:7-alpine，宿主端口 6380） |
| 被测 API | http://127.0.0.1:3001（容器 `zhanglv-api`，Node.js + Express + mysql2 连接池，单进程） |
| 数据表 | users / shuttle_routes / trips / reservations / crowd_reports（5 张核心表） |
| 数据量 | trips 240000 行（其中 route_id=7 共 4800 行）；reservations 20006 行；crowd_reports 20000 行；合成演示数据 |
| 压测目标 | route_id=7，date=2026-12-20，limit=20，返回 20 行 |
| 测量方法 | SQL 直连：预热 5 次 + 正式 30 次；HTTP：预热 10 次 + 正式 120 次顺序请求；百分位用 nearest-rank |

复现命令：

```bash
docker compose up -d --build      # MySQL 8 + Redis 7 + API
npm run seed:mysql                # 生成合成数据（500 用户 / 50 线路 / 240000 班次 / 20000 预约 / 20000 上报）
npm run bench:mysql               # 本脚本：自动切换索引 + 清空缓存并实测
```

查询 SQL（API 中实际执行）：

```sql
SELECT t.id, t.route_id, r.name AS route_name, DATE_FORMAT(t.depart_at, '%Y-%m-%d %H:%i:%s') AS depart_at,
       t.capacity, t.status
  FROM trips t
  JOIN shuttle_routes r ON r.id = t.route_id
 WHERE t.route_id = ? AND t.depart_at >= ? AND t.depart_at < ?
 ORDER BY t.depart_at ASC
 LIMIT ?
-- 参数：route_id, 2026-12-20 00:00:00, 2026-12-21 00:00:00, limit
```

## 2. 先暴露问题：无复合索引时发生了什么

- 表上只有主键和外键索引 `idx_trips_route_fk (route_id)`；本次压测前已执行 `ALTER TABLE trips DROP INDEX idx_trips_route_depart`（结果：dropped）。
- 查询按 `route_id` 过滤后再按 `depart_at` 排序并取前 20 条：无复合索引时，MySQL 需要把该线路全部班次取出、按日期过滤后做 filesort（Using filesort），扫描行数远大于最终返回的 20 行。

优化前 `EXPLAIN`：

```json
[
  {
    "id": 1,
    "select_type": "SIMPLE",
    "table": "r",
    "type": "const",
    "possible_keys": "PRIMARY",
    "key": "PRIMARY",
    "key_len": "4",
    "ref": "const",
    "rows": 1,
    "filtered": 100,
    "Extra": "Using filesort"
  },
  {
    "id": 1,
    "select_type": "SIMPLE",
    "table": "t",
    "type": "ref",
    "possible_keys": "idx_trips_route_fk",
    "key": "idx_trips_route_fk",
    "key_len": "4",
    "ref": "const",
    "rows": 4800,
    "filtered": 11.11,
    "Extra": "Using where"
  }
]
```

## 3. 我改了什么

1. **加复合索引**：`CREATE INDEX idx_trips_route_depart ON trips (route_id, depart_at)`（本次执行结果：created）。`route_id` 等值 + `depart_at` 范围 + `ORDER BY depart_at` 正好走索引顺序扫描，取够 20 行即可提前终止。
2. **加 Redis 读缓存**：`GET /api/trips` 以 `trips:{route_id}:{date}:{limit}` 为 key 缓存响应 JSON，TTL 60 秒；命中时响应头 `X-Cache: HIT` 并跳过 MySQL；`nocache=1` 可强制回源，便于核对缓存一致性。
3. **保留校验与降级**：`limit` 1–50、日期格式、`route_id` 正整数校验；Redis 连接失败时自动降级为直查 MySQL（不影响接口可用性）。

优化后 `EXPLAIN`：

```json
[
  {
    "id": 1,
    "select_type": "SIMPLE",
    "table": "r",
    "type": "const",
    "possible_keys": "PRIMARY",
    "key": "PRIMARY",
    "key_len": "4",
    "ref": "const",
    "rows": 1,
    "filtered": 100,
    "Extra": null
  },
  {
    "id": 1,
    "select_type": "SIMPLE",
    "table": "t",
    "type": "range",
    "possible_keys": "idx_trips_route_fk,idx_trips_route_depart",
    "key": "idx_trips_route_depart",
    "key_len": "9",
    "ref": null,
    "rows": 60,
    "filtered": 100,
    "Extra": "Using index condition"
  }
]
```

## 4. 改前 / 改后指标

### 4.1 MySQL 直连查询耗时（ms，不含 HTTP 与 Node 开销）

| 阶段 | 次数 | 最小 | 平均 | 中位 | P95 | 最大 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 无复合索引（优化前） | 30 | 2.852 | 3.185 | 3.112 | 3.495 | 4.562 |
| 有复合索引（优化后） | 30 | 0.645 | 0.796 | 0.746 | 1.1 | 1.238 |

- 中位耗时 3.112 ms → 0.746 ms（下降 76.0%，约 4.17×）。
- 返回行数：优化前 20 行，优化后 20 行（一致）。

### 4.2 HTTP 接口耗时（ms，`nocache=1`，真实走 API → MySQL）

| 阶段 | 有效样本 | 最小 | 平均 | 中位 | P95 | 最大 | 错误数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 无复合索引（优化前） | 120 | 4.073 | 4.813 | 4.766 | 5.635 | 6.324 | 0 |
| 有复合索引（优化后，无缓存） | 120 | 1.313 | 2.087 | 2.038 | 2.847 | 4.026 | 0 |
| 有复合索引 + Redis 缓存命中 | 120 | 1.021 | 1.369 | 1.276 | 1.971 | 2.602 | 0 |

- 仅加索引：HTTP 中位耗时 4.766 ms → 2.038 ms（下降 57.2%）。
- 再加 Redis 缓存：HTTP 中位耗时 2.038 ms → 1.276 ms（再下降 37.4%）。
- 缓存命中情况（清空 Redis 后先由 1 次请求回源）：首次回源 `X-Cache=MISS`，耗时 3.17 ms；随后 120 次请求中 HIT 120 次、MISS 0 次、其他 0 次。
- 响应一致性：优化前/后 HTTP 返回体第一条记录为 `2026-12-20 06:30:00 / trip #29041`；三条路径均返回 20 行并按 `depart_at` 升序（脚本记录条数与首行用于抽样核对）。

### 4.3 原始样本（ms）

- SQL 无索引（前 30 个）：3.495, 4.562, 3.342, 3.309, 3.183, 3.066, 3.038, 3.175, 2.912, 2.967, 3.01, 2.975, 3.05, 3.112, 2.99, 2.896, 3.099, 2.852, 3.17, 3.136, 3.492, 3.236, 3.283, 3.388, 3.167, 3.228, 3.11, 3.108, 3.233, 2.952
- SQL 有索引（前 30 个）：0.876, 0.75, 0.825, 0.7, 0.817, 0.709, 0.804, 0.781, 0.808, 0.717, 0.712, 0.724, 0.734, 1.1, 1.238, 0.767, 0.645, 0.651, 0.746, 1.041, 0.683, 0.687, 0.667, 0.914, 0.691, 0.646, 0.708, 1.071, 0.856, 0.822
- HTTP 无索引（前 30 个）：6.324, 5.892, 5.635, 5.082, 5.782, 5.055, 4.845, 5.019, 4.56, 4.696, 4.799, 5.208, 5.037, 4.896, 4.688, 5.246, 5.131, 4.506, 4.661, 4.675, 4.852, 5.127, 4.938, 5.326, 4.511, 4.462, 4.3, 4.377, 4.399, 4.79
- HTTP 有索引（前 30 个）：1.508, 1.589, 1.734, 1.985, 1.784, 1.889, 2.124, 1.6, 1.638, 1.357, 3.675, 1.981, 4.026, 2.038, 2.045, 1.552, 1.555, 2.371, 1.597, 1.519, 1.618, 2.523, 2.363, 1.992, 1.605, 1.905, 2.263, 1.698, 1.894, 2.005
- HTTP Redis 命中（前 30 个）：1.845, 1.818, 1.903, 1.353, 1.474, 1.328, 1.431, 1.473, 1.294, 1.324, 2.097, 1.556, 1.202, 1.971, 2.501, 1.308, 1.187, 1.246, 1.773, 1.105, 1.459, 1.717, 1.276, 1.436, 1.764, 1.22, 1.241, 1.05, 1.286, 2.602

## 5. 结论、边界与下一步

1. **索引有效且原因可解释**：优化前 `EXPLAIN` 走 `idx_trips_route_fk` 并出现 `Using filesort`；优化后走 `idx_trips_route_depart`，范围扫描有序返回，中位查询耗时由 3.112 ms 降到 0.746 ms。
2. **缓存收益更大但要付一致性代价**：Redis 命中后接口不再访问 MySQL，中位耗时进一步降到 1.276 ms；代价是 TTL 窗口内读到旧数据。当前 TTL=60s，适用于班次列表这类低频变更数据；预约写接口不走缓存，不产生超卖。
3. **边界（不能夸大）**：这是同一台 Windows 机器上的 Docker Desktop 回环测试、单 API 进程、顺序请求（并发=1），数据为合成数据；只证明该查询在 240000 行规模下索引与缓存有效，不代表生产高并发或真实校车运营数据。
4. **下一步改进**：(a) 用 `k6`/`autocannon` 做并发压测并加连接池上限调优；(b) 预约写入后主动删除对应 `trips:*` 缓存，把一致性窗口从 60s 缩到 0；(c) 班次查询可进一步按 `(route_id, depart_at, status)` 覆盖索引减少回表；(d) 把 Redis 缓存命中率接入监控（INFO stats）。

## 6. 可直接写入生涯发展报告的一段（已按实测数值生成）

> **暴露问题 → 改动 → 指标 → 下一步。** 我为“漳州小绿行”校园出行场景重构了一个 MySQL 8 + Redis 7 的业务后端，压测发现班次查询接口 `GET /api/trips?route_id=7&date=2026-12-20&limit=20` 在 240000 条班次数据下需要按线路过滤后再排序，`EXPLAIN` 显示走外键索引后出现 `Using filesort`，无缓存时 HTTP 中位耗时 4.766 ms。我的改动有两步：先建立复合索引 `idx_trips_route_depart (route_id, depart_at)` 使查询沿索引有序扫描，再为读多写少的班次列表接入 Redis 缓存（key 为 `trips:{route_id}:{date}:{limit}`，TTL 60 秒，`X-Cache` 头可观测命中）。实测 MySQL 查询中位耗时由 3.112 ms 降到 0.746 ms（下降 76.0%），接口中位耗时由 4.766 ms 降到 2.038 ms，缓存命中后进一步降到 1.276 ms（120 次请求中 HIT 120 次）。下一步计划在预约写入后主动失效缓存，并用并发压测验证连接池与缓存击穿场景。数据来源：同一台机器 Docker 容器内实测，详见 `evidence/mysql-redis-optimization.md`。
