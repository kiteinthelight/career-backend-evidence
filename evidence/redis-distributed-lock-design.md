# Redis 分布式锁 single-flight：多副本缓存击穿保护实现方案

> 适用场景：`GET /api/trips` 这类“读多写少、热 key 集中、缓存失效瞬间并发回源”的接口，在 API 多副本部署时保护 MySQL 不被缓存击穿打穿。
>
> 对应实现：`mysql-api/lib/singleflight-lock.js`、`mysql-api/cache.js`、`mysql-api/server.js`、`mysql-api/config.js`；单元测试 `tests/redis-lock.test.js`；压测脚本 `scripts/k6/trips-breakdown.js` + `scripts/run-k6-breakdown.js`；实测记录 `evidence/k6-breakdown-loadtest.md`。

## 1. 为什么进程内 single-flight 不够

`mysql-api/cache.js` 里的 `createSingleFlight()` 用进程内 `Map<cacheKey, Promise>` 合并同一 key 的并发回源：进程内只放行 1 个 leader 执行 SQL，其余请求 `await` 同一个 Promise 并共享结果。它零额外依赖、延迟最低，但**作用域只在单个 Node 进程**：

| 部署形态 | 一个热 key 每次过期时回源 MySQL 的次数 |
| --- | ---: |
| 单实例 + 无保护 | 约等于过期瞬间的在途并发数（k6 实测见 §5） |
| 单实例 + 进程内 single-flight | 1 |
| N 个实例 + 进程内 single-flight | N（每个实例各选 1 个 leader） |
| N 个实例 + Redis 分布式锁 single-flight | 1（全局只有一个 `SET NX` 成功者） |

只要做水平扩容（2 个容器、PM2 cluster、K8s 多 Pod），单机 Map 就会随副本数线性放大回源次数；同时实例重启/滚动发布期间 Map 为空，保护也会短暂失效。因此需要一把**跨进程**的锁，把“选 leader”从进程内提升到 Redis。

## 2. 方案对比与选型

| 方案 | 做法 | 优点 | 代价 / 局限 | 是否采用 |
| --- | --- | --- | --- | --- |
| A. 进程内 Map | 现有 `createSingleFlight` | 零网络开销、单副本最优 | 多副本按 N 倍回源 | 保留，作为单副本路径与 Redis 故障降级 |
| B. Redis 互斥锁 + 双重检查 + 轮询缓存 | `SET lockKey token NX PX ttl`；只有一个实例回源；其他实例轮询缓存 | 改动小、所有实例共享同一份结果、容易理解与测试 | 跟随者多几次 Redis `GET`；注意锁 TTL 与释放原子性 | **本方案** |
| C. 逻辑过期 / stale-while-revalidate | 缓存不物理过期，值里带逻辑过期时间；命中过期值时异步刷新 | 无等待、延迟最低 | 短时间返回旧数据；需要后台刷新锁，业务要接受读旧值 | 可作为下一阶段增强 |
| D. Pub/Sub 通知等待者 | leader 回填后 publish，等待者订阅唤醒 | 等待延迟更低 | 订阅连接、消息丢失与重连复杂度 | 可选优化（轮询改通知） |
| E. Redlock（多 Redis 主节点） | 多数派加锁 | 容忍单 Redis 节点故障 | 成本高、时钟/GC 争议；多数派失联需决定降级或 fail-closed | 已实现为可选后端（`CACHE_LOCK_BACKEND=redlock`），3 节点实测见 `evidence/redlock-verification.md` |

选 B 的核心理由：本场景的目标是**减少重复回源、保护数据库**，不是保证写操作的强互斥；单实例 Redis 锁偶尔丢失最多导致多查一次 MySQL（结果仍正确），风险可接受，收益明确。

## 3. 关键设计（与代码一一对应）

### 3.1 键与 token

- 业务缓存 key：`trips:{route_id}:{date}:{limit}`，TTL `CACHE_TTL_SECONDS`（默认 60s）。
- 锁 key：`lock:sf:{cacheKey}`，例如 `lock:sf:trips:7:2026-12-20:20`（`lockKeyFor()`）。
- 锁的值：每次请求生成的随机 token（`crypto.randomUUID()`），用于“只删自己的锁”。
- 获取：`SET lockKey token NX PX cacheLockTtlMs`（`cache.js` 的 `acquireLock`，node-redis 参数 `{ NX: true, PX: ttlMs }`，返回 `'OK'` 才算抢到）。
- 释放：Lua 原子比较后删除（`RELEASE_LOCK_LUA`，`cache.js` 的 `releaseLock`）：

```lua
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
```

如果直接 `DEL`，会出现经典误删：A 的锁过期 → B 抢到锁 → A 执行完把 B 的锁删掉。比较 token 后，旧持有者删除失败，不影响新持有者。

### 3.2 主流程（`runWithRedisLock`）

```text
请求进来
  ├─ 1. 先读缓存：命中 → HIT（常规路径，不涉及锁）
  └─ 2. 未命中（CACHE_DISTRIBUTED_LOCK=1 且 CACHE_COALESCE=1）
        loop:
          a. acquireLock(lockKey, token, lockTtlMs)
             ├─ 成功：
             │    双重检查 readCache()
             │      ├─ 已命中 → 释放锁，返回 LOCK_WAIT（hit_after_lock，不执行 SQL）
             │      └─ 仍未命中 → loader(): 查 MySQL → 写缓存(EX 60s) → finally 释放锁 → 返回 MISS
             └─ 失败（被别人持有）：
                  读一次缓存
                    ├─ 已命中 → 返回 LOCK_WAIT（不执行 SQL）
                    └─ 未命中：
                        超过 waitMs → 抛 CACHE_LOCK_TIMEOUT（上层降级）
                        否则 sleep(pollMs + random(0..pollMs)) → 再读缓存
                          ├─ 已命中 → 返回 LOCK_WAIT
                          └─ 未命中 → 回到 loop 顶部，再次尝试抢锁（可接手失败的 leader）
```

实现要点：

1. **双重检查**：首次“读缓存未命中”和“拿到锁”之间存在窗口，期间可能已有其他实例回填；拿到锁后再读一次，避免重复 SQL。
2. **先回填缓存，再释放锁**（`finally` 中释放）：保证锁释放时缓存已可读，跟随者下一次轮询即可命中。
3. **轮询抖动**：每次等待 `pollMs + random() * pollMs`（默认 25~50ms），避免所有等待者同一时刻醒来打 Redis。
4. **可接手**：等待循环每次都会再次 `SET NX`；leader 失败释放锁（或锁 TTL 过期）后，等待者中的某一个会接手成为新 leader，而不是全部一直等到超时。
5. **单飞隔离**：跟随者只读 Redis 缓存，不访问 MySQL；返回体复用 leader 写入的缓存 JSON，覆盖 `request_id` 为当前请求，并带 `meta.coalesced_to = leader 的 request_id`、`db_ms: 0`、`leader_db_ms`、`lock_wait_ms`、`lock_attempts`、`singleflight: "redis_lock"`；响应头 `X-Cache: LOCK_WAIT`。
6. **leader 响应**：`X-Cache: MISS`、`meta.cache: "miss"`、`singleflight: "redis_lock"`、`lock_wait_ms`（若经历过等待后接手，`leader_after_wait` 同样按 MISS 返回）。

### 3.3 超时、失败与降级

| 故障 | 行为 | 结果 |
| --- | --- | --- |
| loader（MySQL）抛错 | `finally` 释放锁，错误交给统一错误中间件（`normalizeMysqlError`） | 当前请求返回 4xx/5xx；等待者可接手重试 |
| leader 进程崩溃 | 锁到 `CACHE_LOCK_TTL_MS`（默认 4000ms）自动过期，等待者再次抢锁接手 | 最多多等一个锁 TTL |
| 等待超过 `CACHE_LOCK_WAIT_MS`（1500ms） | 抛 `CACHE_LOCK_TIMEOUT`，`server.js` 记录 `cache_lock_timeout` 并降级到进程内 single-flight（或逐请求回源） | 请求不挂死；极端情况下回源数增加 |
| Redis 不可用 / 断连 | `acquireLock` 抛 `REDIS_UNAVAILABLE` → 包装为 `CACHE_LOCK_UNAVAILABLE`，记录 `cache_lock_unavailable` 并降级到进程内 single-flight | 缓存整体失效，但 API 仍可用（已有降级设计） |
| 锁被其他实例持有且迟迟不回填 | 等待者只轮询，不自行直查 DB | 不产生额外回源；超时后按上一行降级 |
| 释放锁失败（网络抖动） | 忽略释放错误，依靠 `CACHE_LOCK_TTL_MS` 自动过期；不覆盖业务结果 | 最多一个 TTL 内不可重复加锁 |

参数约束（默认值满足）：

```text
CACHE_LOCK_TTL_MS (4000) > MYSQL_QUERY_TIMEOUT_MS (3000) + 约 1000ms 余量
CACHE_LOCK_WAIT_MS (1500) < CACHE_LOCK_TTL_MS (4000)
CACHE_LOCK_POLL_MS (25) 远小于 CACHE_LOCK_WAIT_MS
```

- 锁 TTL 必须大于一次回源的最长耗时，否则会出现“旧 leader 还在查、锁已过期、新 leader 又查一次”的双查窗口（仍正确，但失去单飞意义）。本项目 MySQL 查询有 `MYSQL_QUERY_TIMEOUT_MS`（生产默认 3000ms）兜底，所以锁 TTL 取 4000ms。若将来 loader 可能超过锁 TTL，应增加锁续期（watchdog）或把锁 TTL 与查询超时一起调大。
- `waitMs < lockTtlMs`：等待者不会傻等到锁过期之后才降级；正常情况下 leader 回填在几毫秒 ~ 查询超时内完成，1500ms 足够；超出说明源库异常慢或 leader 异常，此时降级更合理。
- mysql2 的 query timeout 只停止客户端等待、不会取消服务端语句（见 `evidence/mysql-timeout-504.md`），因此极端慢查询下新 leader 可能接手并再次查询；这属于“宁可多查一次，不把请求全挂死”的取舍，生产应配合 `MAX_EXECUTION_TIME`/`KILL QUERY`。

### 3.4 配置与开关

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `CACHE_COALESCE` | `1` | `0`=关闭所有回源合并（对照实验）；`1`=开启 |
| `CACHE_DISTRIBUTED_LOCK` | `0` | `0`=仅进程内 Map（保持原有单副本行为）；`1`=额外启用 Redis 分布式锁 |
| `CACHE_LOCK_BACKEND` | `redis` | `redis`=单实例 `SET NX PX`；`redlock`=≥3 个独立 Redis 主节点多数派（需配 `CACHE_REDLOCK_URLS`） |
| `CACHE_REDLOCK_URLS` | 空 | 逗号分隔的独立 Redis 主节点 URL，仅 `redlock` 后端使用（如 `redis://127.0.0.1:6393,redis://127.0.0.1:6394,redis://127.0.0.1:6395`） |
| `CACHE_LOCK_TTL_MS` | `4000` | 锁自动过期时间（毫秒） |
| `CACHE_LOCK_WAIT_MS` | `1500` | 跟随者最长等待时间（毫秒） |
| `CACHE_LOCK_POLL_MS` | `25` | 跟随者轮询缓存的基础间隔（毫秒），实际叠加 0~pollMs 抖动 |

默认保持 `0` 是为了不改变现有单副本部署的行为；多副本部署（`docker compose up --scale api=2` 或 K8s replicas>1）应设为 `1`。启动日志 `server_started` 会打印 `cache_distributed_lock / cache_lock_ttl_ms / cache_lock_wait_ms / cache_lock_poll_ms` 便于核对。

### 3.5 可观测性

- 响应头 `X-Cache`：`HIT`（缓存命中）、`MISS`（leader 回源）、`LOCK_WAIT`（跨实例等待并复用 leader 结果）、`COALESCED`（进程内共享）、`BYPASS`（`nocache=1`）。
- 响应 `meta`：`singleflight: "redis_lock"`、`lock_wait_ms`、`lock_attempts`、`coalesced_to`（leader request_id）、`leader_db_ms`、`db_ms`。
- 日志：仅异常事件打 warn（`cache_lock_timeout`、`cache_lock_unavailable`、`redis_lock_release_failed`），避免高 QPS 下每请求打日志；建议生产接入指标：锁抢占成功率、`lock_wait_ms` P95、超时/降级次数、`LOCK_WAIT` 占比（本次压测已用 k6 自定义 Counter 统计）。
- 压测后的核对项：`general_log` 中 trips 查询数应等于 `MISS` 数；`LOCK_WAIT` 请求不产生 SQL；结束后 `lock:sf:trips:...` 无残留。

## 4. 正确性边界与风险说明

1. **单实例/主从 Redis 的切换窗口（已实测）**：锁写入后尚未复制到从库时主库故障，提升后的新主没有锁键，另一实例可再次拿到锁——受控实测同波 10 并发出现 2 个 leader / 2 次 trips 查询（基线 1 次），数据仍正确；若锁已复制到从库，提升后锁仍在，新主 `SET NX` 被拒。详见 `evidence/redis-lock-failover.md`。Redlock 可选后端（`evidence/redlock-verification.md`）在 3/3、2/3 节点存活时保持 1 次回源；1/3 时抛 `CACHE_LOCK_UNAVAILABLE` 并降级到进程内 single-flight（2 实例 → 2 次回源）。
2. **不是强一致写锁**：本锁只保护“缓存回填”这一读路径，不承载订单/库存类写操作；若未来用于写路径，需要 fencing token 或数据库乐观锁，不能只靠 `SET NX PX`。
3. **锁过期与双查窗口**：如 §3.3 所述，loader 耗时超过锁 TTL 时可能出现双查；所以锁 TTL 与查询超时必须成对配置并留余量。
4. **轮询成本**：每 25~50ms 一次 Redis GET；若热点 key 频繁失效且并发极高，可改用 Pub/Sub 或 BLPOP 通知降低无效轮询（属于优化，不是正确性必须）。
5. **未覆盖的缓存问题**：缓存穿透（空值缓存/布隆过滤器）、缓存雪崩（TTL 抖动/多级缓存）不在本方案范围内；本方案只解决击穿（单热 key 失效瞬间的并发回源）。
6. **实验条件**：k6 实测在单机回环、`TTL=3s`、固定 VU 下进行，具体数字见 `evidence/k6-breakdown-loadtest.md`；不代表生产流量与网络分布。

## 5. 验证结果

- 单元测试：`npm test` **27/27 通过**，其中 `tests/redis-lock.test.js` 7 项（锁 key 前缀、单 leader 回源并释放、双重检查不回源、并发争抢仅 1 次 loader、leader 失败释放锁后等待者接手、等待超时 `CACHE_LOCK_TIMEOUT` 且不删别人的锁、Redis 不可用 `CACHE_LOCK_UNAVAILABLE`）；`tests/redlock.test.js` 7 项（全节点成功、1 节点故障仍多数派、锁被占用不误删、多数派不可达回滚部分锁、锁占用与不可用区分、有效期耗尽回滚、至少 3 个节点 URL）。
- k6 长时压测（2026-12-16，真实执行；完整记录见 `evidence/k6-breakdown-loadtest.md`，原始输出 `evidence/raw/k6-*.stdout.txt` / `*.summary.json`）：4 模式 × **50 VU × 90s**，TTL 缩短为 3s，共 30 次过期波次，累计约 229 万请求，全部 HTTP 200、20 条班次、失败率 0、check 通过率 100%：

| 模式 | 请求数 | X-Cache MISS | MySQL trips 查询 | 每波 DB 查询（均值 / 最大） | 每秒 DB 峰值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 单实例 · 无保护 | 434,475 | 1,500 | 1,500 | 50 / 50 | 50 |
| 单实例 · 进程内 single-flight | 432,709 | 30 | 30 | 1 / 1 | 1 |
| 双实例 · 仅进程内 single-flight | 683,192 | 57 | 57 | 1.9 / 2 | 2 |
| 双实例 · Redis 分布式锁 | 738,364 | 30 | 30 | 1 / 1 | 1 |

- 结论：无保护时每次过期回源数与过期瞬间在途并发同量级（50 VU → 50 次/波）；进程内 single-flight 将其压到 1 次/波；双实例仅进程内方案回到 1.9~2 次/波（按副本数放大）；Redis 分布式锁使双实例回到 **1 次/波**，总 DB 查询相对双实例进程内方案再降 **47.4%**（57 → 30），且结束后无锁键残留。
- 延迟口径如实说明：本次高 RPS（单实例约 4.8k RPS、双实例约 7.6k~8.2k RPS）下单实例无保护与 single-flight 的中位延迟几乎相同（9.85 vs 9.99 ms，P95 12.39 vs 12.36 ms），因为主要耗时来自同机 Node/Redis HIT 路径与 k6 共享 CPU，而不是每 3 秒一次的 DB 回源；**击穿放大的直接证据是 DB 回源次数与每秒峰值，不是这次实验里的 HTTP 延迟分位**。
- 主从切换实测（2026-12-16 追加，`npm run exp:lock-failover`，详见 `evidence/redis-lock-failover.md`，原始数据 `evidence/raw/redis-lock-failover.json`）：临时 Redis 主从容器 + 两 API 进程 + MySQL 表锁窗口；10 并发在无切换基线为 1 MISS / 9 LOCK_WAIT / 1 次 trips 查询；强制复制断链后提升从库并下线旧主（新主 `EXISTS lockKey = 0`）时出现 2 MISS / 8 LOCK_WAIT / 2 次 trips 查询，全部 200 / 20 条且 `request_id` 唯一；锁已复制（复制耗时 2 ms）再提升时新主 `SET NX` 被拒（锁存活）。
- Redlock 实测（2026-12-16 追加，`npm run exp:redlock`，详见 `evidence/redlock-verification.md`，原始数据 `evidence/raw/redlock-verification.json`）：3 个独立主节点 quorum=2；3/3 与 2/3 存活均为 1 MISS / 9 LOCK_WAIT / 1 次 trips 查询、无 `cache_lock_unavailable` 日志；1/3 存活时 10 条请求均记录降级并转为进程内 single-flight（2 MISS / 8 COALESCED / 2 次 trips 查询），接口全部 200 / 20 条，存活节点无锁残留。
- 团队一页纸：`materials/redis-lock-one-pager.pdf`（源文件 `materials/redis-lock-one-pager.html`）。
- 复现命令：

```bash
docker compose up -d
npm test                     # 27/27（含 redlock 7 项）
npm run bench:k6             # 4 模式 × 50 VU × 90s（可用 K6_DURATION / K6_VUS / K6_MODES 调整）
npm run exp:lock-failover    # Redis 主从切换：基线 / 已复制切换 / 复制断链窗口故障
npm run exp:redlock          # Redlock 3 节点：3/3、2/3、1/3 存活
```

## 6. 后续演进

1. **逻辑过期 + 异步刷新**：命中逻辑过期值时由单个后台任务刷新，其他请求直接返回旧值，把等待从请求链路移走（需业务允许短时旧值）。
2. **Pub/Sub 唤醒**：leader 回填后 publish 一个 `cache_filled:{key}`，等待者订阅即可在毫秒级醒来，减少轮询 Redis 的无效请求。
3. **锁续期与指标**：当 loader 耗时不可控时引入 watchdog 续期；把 `lock_wait_ms`、超时降级次数接入监控面板并设告警。
4. **多副本部署验证**：在真实容器多副本（`docker compose up --scale api=2`）下用相同 k6 脚本回归；本次实验用两个临时 Node 进程模拟多副本，共享同一 MySQL/Redis。
