'use strict';

/**
 * 实测：当前 Redis 分布式锁（单实例 SET NX PX）在 Redis 主从切换时的边界行为。
 *
 * 拓扑（全部为临时容器/进程，不动运行中的业务容器）：
 *   - 临时 Redis 主库 P（127.0.0.1:6391）与从库 R（127.0.0.1:6392），真实主从复制；
 *   - API A 始终连 P；API B 基线连 P，切换场景连 R（模拟服务发现把流量切到新主）；
 *   - MySQL 用真实表锁 LOCK TABLES trips WRITE, shuttle_routes READ 拉长回源窗口，
 *     用 root general_log 统计实际 trips SELECT 次数（每条 SQL 与 X-Cache MISS 对应）。
 *
 * 三个场景：
 *   A. 无切换基线：10 并发打向连同一个主库的两个实例，预期 1 leader / 1 次 DB 查询；
 *   C. 锁已复制到从库后再提升：验证锁键在从库存在时，新主上 SET NX 无法再拿到锁；
 *   B. 复制断链窗口内主库故障（异步复制延迟/网络分区）：leader A 在旧主拿到锁后，
 *      旧主下线、从库提升为新主（没有锁键），B 的并发请求可在新主再次拿到锁，
 *      预期出现 2 个 leader / 2 次 DB 查询（数据仍正确，但保护失效）。
 *
 * 产出：evidence/redis-lock-failover.md、evidence/raw/redis-lock-failover.json
 * 运行：npm run exp:lock-failover
 */

const fs = require('fs');
const path = require('path');
const {
  ROOT, sleep, round, waitForHttp, startApi, stopApi,
} = require('./lib/experiment-utils');
const harness = require('./lib/redis-exp');

const ROUTE_ID = 7;
const DATE = '2026-12-20';
const LIMIT = 20;
const CACHE_KEY = `trips:${ROUTE_ID}:${DATE}:${LIMIT}`;
const LOCK_KEY = `lock:sf:${CACHE_KEY}`;
const TRIPS_PATH = `/api/trips?route_id=${ROUTE_ID}&date=${DATE}&limit=${LIMIT}`;
const CONCURRENCY = Number(process.env.EXP_CONCURRENCY || 10);
const HOLD_MS = Number(process.env.EXP_HOLD_MS || 800);

const P_PORT = 6391;
const R_PORT = 6392;
const API_A_PORT = 3031;
const API_B_PORT = 3032;

const REPORT_PATH = path.join(ROOT, 'evidence', 'redis-lock-failover.md');
const RAW_PATH = path.join(ROOT, 'evidence', 'raw', 'redis-lock-failover.json');

const TAG = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NET = `zl-exp-failover-${TAG}`;
const P_NAME = `zl-exp-failover-p-${TAG}`;
const R_NAME = `zl-exp-failover-r-${TAG}`;

function apiEnv(redisUrl) {
  return {
    REDIS_URL: redisUrl,
    CACHE_TTL_SECONDS: '60',
    CACHE_COALESCE: '1',
    CACHE_DISTRIBUTED_LOCK: '1',
    CACHE_LOCK_BACKEND: 'redis',
    CACHE_LOCK_TTL_MS: '9000',
    CACHE_LOCK_WAIT_MS: '7000',
    CACHE_LOCK_POLL_MS: '25',
    MYSQL_QUERY_TIMEOUT_MS: '5000',
  };
}

async function waitApi(base) {
  const res = await waitForHttp(`${base}/api/health`, { timeoutMs: 25000, predicate: (r) => r.status === 200 });
  try { await res.body?.cancel(); } catch (_) { /* ignore */ }
}

async function clearKeysAndVerifyReplica(adminP, adminR) {
  await adminP.del(CACHE_KEY);
  await adminP.del(LOCK_KEY);
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const [c, l] = await Promise.all([adminR.get(CACHE_KEY), adminR.get(LOCK_KEY)]);
    if (c === null && l === null) return { cleared: true, wait_ms: Date.now() - started };
    await sleep(25);
  }
  return { cleared: false, wait_ms: Date.now() - started };
}

async function waitForLockKey(adminP, key, { timeoutMs = 3000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await adminP.get(key);
      if (value !== null) return { found: true, ms: Date.now() - started };
    } catch (_) { /* ignore */ }
    await sleep(15);
  }
  return { found: false, ms: Date.now() - started };
}

// 场景 A：无主从切换基线（A、B 都连主库 P）
async function runBaseline(ctx) {
  const clear = await clearKeysAndVerifyReplica(ctx.adminP, ctx.adminR);
  await ctx.queryLog.resetAndStart();
  const started = Date.now();
  await ctx.lockConn.query('LOCK TABLES trips WRITE, shuttle_routes READ');
  const jobs = [];
  for (let i = 0; i < CONCURRENCY; i += 1) {
    const base = i % 2 === 0 ? ctx.apiA : ctx.apiB;
    jobs.push(harness.requestJson(base + TRIPS_PATH));
  }
  await sleep(HOLD_MS);
  await ctx.lockConn.query('UNLOCK TABLES');
  const responses = await Promise.all(jobs);
  const dbQueries = await ctx.queryLog.stopAndCount();
  const wallMs = Date.now() - started;
  return {
    name: 'baseline-no-failover',
    clear,
    hold_ms: HOLD_MS,
    wall_ms: wallMs,
    summary: harness.summarizeResponses(responses, LIMIT),
    db_trips_queries: dbQueries,
    responses: responses.map((r) => ({ status: r.status, x_cache: r.x_cache, rows: r.rows, request_id: r.request_id, ms: r.ms })),
  };
}

// 场景 C：锁键已复制到从库后再提升，验证锁在新主仍存在
async function runReplicatedLockCheck(ctx) {
  await ctx.adminP.del(LOCK_KEY);
  await sleep(120);
  const token = `repl-check-${TAG}`;
  const started = Date.now();
  const setReply = await ctx.adminP.sendCommand(['SET', LOCK_KEY, token, 'NX', 'PX', '9000']);
  let replicaValue = null;
  let replicateMs = null;
  while (Date.now() - started < 3000) {
    replicaValue = await ctx.adminR.get(LOCK_KEY);
    if (replicaValue === token) { replicateMs = Date.now() - started; break; }
    await sleep(10);
  }

  await ctx.adminR.sendCommand(['REPLICAOF', 'NO', 'ONE']);
  await sleep(40);
  const valueAfterPromote = await ctx.adminR.get(LOCK_KEY);
  const secondAcquire = await ctx.adminR.sendCommand(['SET', LOCK_KEY, 'other-token', 'NX', 'PX', '9000']);
  await ctx.adminR.del(LOCK_KEY);

  // 恢复主从关系供场景 B 使用
  await ctx.adminR.sendCommand(['REPLICAOF', 'redis-primary', '6379']);
  const restoreMs = await harness.waitReplicationUp(ctx.adminR, { timeoutMs: 10000 });
  await ctx.adminP.del(CACHE_KEY);
  await ctx.adminP.del(LOCK_KEY);
  await sleep(150);

  return {
    name: 'replicated-lock-then-promote',
    set_on_primary: setReply === 'OK',
    replicated_to_replica: replicaValue === token,
    replicate_ms: replicateMs,
    survives_after_promote: valueAfterPromote === token,
    second_acquire_reply: secondAcquire === null ? null : String(secondAcquire),
    second_acquire_blocked: secondAcquire === null,
    restored_replication_ms: restoreMs,
  };
}

// 场景 B：复制断链窗口内主库故障 + 从库提升为新主
async function runFailoverLostLock(ctx) {
  const clear = await clearKeysAndVerifyReplica(ctx.adminP, ctx.adminR);

  // 模拟异步复制延迟/网络分区：从库不再接收主库增量（指向不可达端口）
  await ctx.adminR.sendCommand(['REPLICAOF', '127.0.0.1', '6398']);
  const linkDownMs = await harness.waitReplicationDown(ctx.adminR, { timeoutMs: 5000 });

  await ctx.queryLog.resetAndStart();
  const started = Date.now();
  await ctx.lockConn.query('LOCK TABLES trips WRITE, shuttle_routes READ');
  const leaderA = harness.requestJson(ctx.apiA + TRIPS_PATH);

  const lockSeen = await waitForLockKey(ctx.adminP, LOCK_KEY, { timeoutMs: 3000 });
  await sleep(120);

  // 故障切换：从库提升为新主，旧主下线；新主上不包含尚未复制的锁键
  await ctx.adminR.sendCommand(['REPLICAOF', 'NO', 'ONE']);
  await sleep(30);
  const lockExistsOnPromoted = await ctx.adminR.exists(LOCK_KEY);
  const roleReply = await ctx.adminR.sendCommand(['ROLE']);
  const promotedRole = Array.isArray(roleReply) ? String(roleReply[0]) : String(roleReply);

  await harness.rmContainer(P_NAME);
  const primaryKilledMs = Date.now() - started;

  // 业务流量切到新主：其余 9 个并发请求发给连 R 的 API B
  const followers = [];
  for (let i = 0; i < CONCURRENCY - 1; i += 1) followers.push(harness.requestJson(ctx.apiB + TRIPS_PATH));

  const elapsed = Date.now() - started;
  await sleep(Math.max(180, HOLD_MS - elapsed));
  await ctx.lockConn.query('UNLOCK TABLES');
  const responses = await Promise.all([leaderA, ...followers]);
  const dbQueries = await ctx.queryLog.stopAndCount();
  const summary = harness.summarizeResponses(responses, LIMIT);

  return {
    name: 'failover-during-async-replication-window',
    clear,
    replication_link_down_ms: linkDownMs,
    lock_seen_on_old_primary: lockSeen.found,
    lock_seen_ms: lockSeen.ms,
    promoted_replica_role: promotedRole,
    lock_exists_on_promoted_replica: lockExistsOnPromoted === 1,
    old_primary_removed_ms: primaryKilledMs,
    wall_ms: Date.now() - started,
    summary,
    db_trips_queries: dbQueries,
    leader_a: { status: responses[0].status, x_cache: responses[0].x_cache, rows: responses[0].rows, request_id: responses[0].request_id, ms: responses[0].ms },
    followers_x_cache: responses.slice(1).map((r) => r.x_cache),
    responses: responses.map((r) => ({ status: r.status, x_cache: r.x_cache, rows: r.rows, request_id: r.request_id, ms: r.ms })),
  };
}

function buildMarkdown(report) {
  const base = report.baseline;
  const repl = report.replicated_lock;
  const fo = report.failover;
  const lines = [];
  lines.push('# Redis 分布式锁主从切换实测：异步复制窗口内主库故障会丢锁（含已复制存活对照）');
  lines.push('');
  lines.push(`> 由 \`npm run exp:lock-failover\` 在 ${report.generated_at} 真实执行并自动写入本文件；原始数据见 \`evidence/raw/redis-lock-failover.json\`。`);
  lines.push('> 全部为临时 Docker 容器（`redis:7-alpine` 真实主从复制）与临时 API 进程；MySQL 表锁用于放大回源窗口，`general_log` 统计真实 trips 查询次数。');
  lines.push('');
  lines.push('## 1. 测试设计');
  lines.push('');
  lines.push('- 拓扑：主库 `P` 容器（宿主端口 6391）+ 从库 `R` 容器（6392，`--replicaof` 真实复制）；API A 连 `P`；基线时 API B 也连 `P`，切换场景改由连 `R` 的 API B 承接新主流量（模拟服务发现切流）。');
  lines.push(`- 热 key：\`${CACHE_KEY}\`；锁 key：\`${LOCK_KEY}\`；锁参数 \`CACHE_LOCK_TTL_MS=9000\`、\`CACHE_LOCK_WAIT_MS=7000\`、\`MYSQL_QUERY_TIMEOUT_MS=5000\`（均通过临时 API 进程环境变量注入，不改运行中容器配置）。`);
  lines.push(`- 并发与窗口：每场景 ${CONCURRENCY} 个并发请求；先执行 \`LOCK TABLES trips WRITE, shuttle_routes READ\` 保持约 ${HOLD_MS} ms 再 \`UNLOCK TABLES\`，让拿到锁的 leader 停在 MySQL 查询阶段，放大“锁已持有但缓存未回填”的窗口；随后用 root 连接开启 \`general_log(TABLE)\`，按语句过滤统计真实 trips SELECT 次数。`);
  lines.push('- 场景 A（无切换基线）：两个实例都连主库 P，10 并发；预期 1 个 leader（`X-Cache: MISS`）+ 9 个 `LOCK_WAIT` + 1 次 DB 查询。');
  lines.push('- 场景 C（锁已复制后再切换）：在主库 `SET lockKey token NX PX 9000`，轮询确认从库已同步到相同 token 后，把从库提升为新主（`REPLICAOF NO ONE`），检查锁键仍在、新主上其他实例 `SET NX` 无法拿到锁；随后恢复主从供场景 B 使用。');
  lines.push('- 场景 B（异步复制窗口内主库故障）：先让从库复制断链（`REPLICAOF 127.0.0.1 6398` 模拟复制延迟/网络分区，使随后写入主库的锁不会同步到从库）；A 在 P 上拿到锁并开始回源后，将从库提升为新主并下线旧主；其余 9 个并发请求打到连新主的 API B，观察是否出现双 leader。');
  lines.push('');
  lines.push('## 2. 结果总表');
  lines.push('');
  lines.push('| 场景 | 请求数 | HTTP 200 / 20 条 | X-Cache（MISS / LOCK_WAIT） | MySQL trips 查询 | 结论 |');
  lines.push('| --- | ---: | --- | --- | ---: | --- |');
  lines.push(`| A 无切换基线（共享主库） | ${base.summary.total} | ${base.summary.http_200} / ${base.summary.rows_expected} | ${base.summary.x_cache.MISS} / ${base.summary.x_cache.LOCK_WAIT} | **${base.db_trips_queries}** | 锁正常合并为 1 个 leader |`);
  lines.push(`| B 复制断链窗口内主库故障 | ${fo.summary.total} | ${fo.summary.http_200} / ${fo.summary.rows_expected} | ${fo.summary.x_cache.MISS} / ${fo.summary.x_cache.LOCK_WAIT} | **${fo.db_trips_queries}** | 旧锁随旧主丢失，新主再次放行 leader（同波 2 次回源，数据仍正确） |`);
  lines.push('');
  lines.push('场景 C（锁已复制后再切换）：');
  lines.push('');
  lines.push('| 检查项 | 实测 |');
  lines.push('| --- | --- |');
  lines.push(`| 主库 SET NX PX 返回 OK | ${repl.set_on_primary ? '是' : '否'} |`);
  lines.push(`| 从库同步到相同 token | ${repl.replicated_to_replica ? '是' : '否'}（${repl.replicate_ms === null ? 'n/a' : repl.replicate_ms + ' ms'}） |`);
  lines.push(`| 从库提升为新主后锁键仍在 | ${repl.survives_after_promote ? '是' : '否'} |`);
  lines.push(`| 新主上另一实例 SET NX 被拒绝 | ${repl.second_acquire_blocked ? '是（返回 nil）' : '否（返回 ' + repl.second_acquire_reply + '）'} |`);
  lines.push(`| 恢复主从耗时 | ${repl.restored_replication_ms} ms |`);
  lines.push('');
  lines.push('## 3. 场景 B 关键过程');
  lines.push('');
  lines.push(`- 复制断链耗时 ${fo.replication_link_down_ms} ms；A 的 leader 在旧主上出现锁键（等待 ${fo.lock_seen_ms} ms）。`);
  lines.push(`- 从库提升后角色：\`${fo.promoted_replica_role}\`；新主上 \`EXISTS ${LOCK_KEY}\` = **${fo.lock_exists_on_promoted_replica ? 1 : 0}**（锁键未随复制到达新主）。`);
  lines.push(`- 旧主容器下线（\`docker rm -f\`）发生在起跑后 ${fo.old_primary_removed_ms} ms；A 的请求仍返回 ${fo.leader_a.status} / ${fo.leader_a.x_cache} / ${fo.leader_a.rows} 条（回填缓存失败只记录日志，不影响已查出的响应）。`);
  lines.push(`- 9 个 B 请求的 \`X-Cache\`：\`${fo.followers_x_cache.join(', ')}\`；实际 trips 查询 ${fo.db_trips_queries} 次，等于 2 个 leader 各 1 次。`);
  lines.push('');
  lines.push('## 4. 结论');
  lines.push('');
  lines.push(`1. **正常情况下锁有效**：无切换时，两个实例共享主库，10 并发只产生 ${base.summary.x_cache.MISS} 个 leader、${base.db_trips_queries} 次 trips 查询，其余 ${base.summary.x_cache.LOCK_WAIT} 个请求返回 \`LOCK_WAIT\` 并共享缓存结果。`);
  lines.push(`2. **异步复制窗口内主库故障会丢锁**：若锁写入后尚未同步到从库就发生主库故障/切换，新主没有该锁键，另一个实例可以再次拿到锁。本次受控实验出现 **${fo.summary.x_cache.MISS} 个 leader、${fo.db_trips_queries} 次 trips 查询**（基线 ${base.db_trips_queries} 次），所有请求仍返回 HTTP 200 与 ${LIMIT} 条正确数据。`);
  lines.push('3. **锁已复制时切换可存活**：场景 C 表明锁键已同步到从库时，提升后新主仍持有锁，其他实例的 `SET NX` 被拒绝（不会立刻双 leader）；风险集中在“写锁后到复制完成前”的短窗口以及客户端写入被切到新主后的缓存回填路径。');
  lines.push('4. **对当前读路径的含义**：本锁只保护“缓存回填回源”，丢锁的后果是多一次 MySQL 查询而不是数据错误；因此单实例 Redis 锁在可接受多查一次的读场景仍可用。若团队不能接受该放大、或要把锁用于写/扣减等强互斥路径，应使用多节点 Redlock/共识系统，并在写路径叠加 fencing token 或数据库层原子校验。');
  lines.push('5. **可选缓解**：若仍用单实例/主从 Redis，可在锁写入后等待复制确认（如 Redis `WAIT`）再开始回源，并配合客户端在故障切换后重连新主；但 `WAIT` 只能降低窗口，不能替代 fencing。');
  lines.push('');
  lines.push('## 5. 边界与未覆盖项');
  lines.push('');
  lines.push('- 单机 Docker Desktop 回环；并发固定为 10、表锁保持约 800 ms 是为稳定观测受控参数，不代表生产流量与真实故障时序。');
  lines.push('- 场景 B 通过 `REPLICAOF 127.0.0.1 6398` 强制复制断链来模拟“锁写入尚未同步”的窗口，属于真实 Redis 主从拓扑下的受控故障注入，不是随机网络分区；未接入 Sentinel/Cluster 自动切换。');
  lines.push('- API 进程固定连接一个 Redis URL，未实现客户端自动切主；场景 B 用连旧主的 A 与连新主的 B 分别代表切换前后的流量，缓存回填在旧主失败只记录 `cache_fill_failed`。');
  lines.push('- 实验只证明锁互斥边界与回源次数，不涉及缓存雪崩/穿透、长时高并发下的锁续期或 GC 停顿。');
  lines.push('');
  lines.push('## 6. 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('npm run exp:lock-failover');
  lines.push('```');
  lines.push('');
  lines.push('## 7. 机器可读摘要');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify({
    generated_at: report.generated_at,
    concurrency: report.concurrency,
    hold_ms: report.hold_ms,
    baseline: {
      summary: base.summary,
      db_trips_queries: base.db_trips_queries,
      clear: base.clear,
    },
    replicated_lock: repl,
    failover: {
      replication_link_down_ms: fo.replication_link_down_ms,
      lock_seen_on_old_primary: fo.lock_seen_on_old_primary,
      lock_exists_on_promoted_replica: fo.lock_exists_on_promoted_replica,
      old_primary_removed_ms: fo.old_primary_removed_ms,
      summary: fo.summary,
      db_trips_queries: fo.db_trips_queries,
      leader_a: fo.leader_a,
      followers_x_cache: fo.followers_x_cache,
    },
    checks: report.checks,
    expectations: report.expectations,
    pass: report.pass,
  }, null, 2));
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const generatedAt = new Date().toISOString();
  const apiProcs = [];
  let adminP = null;
  let adminR = null;
  let lockConn = null;
  let queryLog = null;

  console.log(`[exp:failover] 启动临时主从容器（${P_NAME} / ${R_NAME}）...`);
  try {
    await harness.createNetwork(NET);
    await harness.runRedisContainer({
      name: P_NAME,
      network: NET,
      aliases: ['redis-primary'],
      hostPort: P_PORT,
      args: ['--repl-diskless-sync-delay', '0'],
    });
    adminP = await harness.waitRedisReady(P_PORT);

    await harness.runRedisContainer({
      name: R_NAME,
      network: NET,
      hostPort: R_PORT,
      args: ['--replicaof', 'redis-primary', '6379', '--repl-diskless-sync-delay', '0'],
    });
    adminR = await harness.waitRedisReady(R_PORT);
    const replUpMs = await harness.waitReplicationUp(adminR, { timeoutMs: 12000 });
    console.log(`[exp:failover] 主从复制就绪（${replUpMs} ms）`);

    lockConn = await harness.createRootConnection();
    const logConn = await harness.createRootConnection();
    queryLog = harness.createQueryLog(logConn);

    const apiA = startApi({ port: API_A_PORT, tag: 'failover-a', env: apiEnv(`redis://127.0.0.1:${P_PORT}`) });
    apiProcs.push(apiA);
    const apiB1 = startApi({ port: API_B_PORT, tag: 'failover-b-base', env: apiEnv(`redis://127.0.0.1:${P_PORT}`) });
    apiProcs.push(apiB1);
    await Promise.all([
      waitApi(`http://127.0.0.1:${API_A_PORT}`),
      waitApi(`http://127.0.0.1:${API_B_PORT}`),
    ]);

    const ctxBase = {
      adminP, adminR, lockConn, queryLog,
      apiA: `http://127.0.0.1:${API_A_PORT}`,
      apiB: `http://127.0.0.1:${API_B_PORT}`,
    };

    console.log('[exp:failover] 场景 A：无切换基线（两个实例共享主库）...');
    const baseline = await runBaseline(ctxBase);

    // 切换场景的 API B 必须连从库 R；先停掉连主库的基线 B
    await stopApi(apiB1);
    await sleep(250);
    const apiB2 = startApi({ port: API_B_PORT, tag: 'failover-b-replica', env: apiEnv(`redis://127.0.0.1:${R_PORT}`) });
    apiProcs.push(apiB2);
    await waitApi(`http://127.0.0.1:${API_B_PORT}`);

    console.log('[exp:failover] 场景 C：锁已复制后再提升从库...');
    const replicatedLock = await runReplicatedLockCheck(ctxBase);

    console.log('[exp:failover] 场景 B：复制断链窗口内主库故障 + 从库提升...');
    const failover = await runFailoverLostLock(ctxBase);

    const checks = {
      baseline_all_http_200: baseline.summary.http_200 === CONCURRENCY,
      baseline_all_rows_20: baseline.summary.rows_expected === CONCURRENCY,
      baseline_unique_request_ids: baseline.summary.unique_request_ids === CONCURRENCY,
      baseline_single_leader_and_one_db_query: baseline.summary.x_cache.MISS === 1 && baseline.db_trips_queries === 1,
      baseline_followers_lock_wait: baseline.summary.x_cache.LOCK_WAIT === CONCURRENCY - 1,
      replicated_lock_synced_to_replica: replicatedLock.replicated_to_replica && replicatedLock.replicate_ms !== null,
      replicated_lock_survives_promotion: replicatedLock.survives_after_promote && replicatedLock.second_acquire_blocked,
      failover_all_http_200: failover.summary.http_200 === CONCURRENCY,
      failover_all_rows_20: failover.summary.rows_expected === CONCURRENCY,
      failover_unique_request_ids: failover.summary.unique_request_ids === CONCURRENCY,
      failover_lock_missing_on_new_primary: failover.lock_exists_on_promoted_replica === false,
      failover_two_leaders_two_db_queries: failover.summary.x_cache.MISS === 2 && failover.db_trips_queries === 2,
      failover_followers_shared_on_new_leader: failover.summary.x_cache.LOCK_WAIT === CONCURRENCY - 2,
      general_log_equals_miss_baseline: baseline.db_trips_queries === baseline.summary.x_cache.MISS,
      general_log_equals_miss_failover: failover.db_trips_queries === failover.summary.x_cache.MISS,
    };
    const expectations = {
      baseline_one_db_query_per_wave: baseline.db_trips_queries === 1,
      failover_amplifies_db_queries: failover.db_trips_queries > baseline.db_trips_queries,
      replicated_lock_is_not_lost: replicatedLock.survives_after_promote === true,
    };
    const pass = Object.values(checks).every(Boolean) && Object.values(expectations).every(Boolean);

    const report = {
      generated_at: generatedAt,
      concurrency: CONCURRENCY,
      hold_ms: HOLD_MS,
      baseline,
      replicated_lock: replicatedLock,
      failover,
      checks,
      expectations,
      pass,
    };
    fs.mkdirSync(path.dirname(RAW_PATH), { recursive: true });
    fs.writeFileSync(RAW_PATH, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(REPORT_PATH, buildMarkdown(report), 'utf8');

    console.log('[exp:failover] wrote', REPORT_PATH);
    console.log(JSON.stringify({ baseline: { summary: baseline.summary, db: baseline.db_trips_queries }, replicated_lock: replicatedLock, failover: { summary: failover.summary, db: failover.db_trips_queries }, checks, expectations, pass }, null, 2));
    if (!pass) process.exitCode = 1;
  } finally {
    for (const proc of apiProcs) { try { await stopApi(proc); } catch (_) { /* ignore */ } }
    try { if (lockConn) await lockConn.end(); } catch (_) { /* ignore */ }
    try { if (queryLog) await queryLog.close(); } catch (_) { /* ignore */ }
    try { if (adminP) await adminP.quit(); } catch (_) { /* ignore */ }
    try { if (adminR) await adminR.quit(); } catch (_) { /* ignore */ }
    await harness.rmContainer(P_NAME);
    await harness.rmContainer(R_NAME);
    await harness.removeNetwork(NET);
  }
}

main().catch((err) => {
  console.error('[exp:failover] FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
