'use strict';

/**
 * 实测：Redlock（3 个彼此独立的 Redis 主节点、多数派 quorum=2）在节点部分/多数故障时的表现。
 *
 * 拓扑（全部为临时容器/进程，不动运行中的业务容器）：
 *   - 3 个独立 Redis 主容器：node1=6393（同时作为业务缓存 REDIS_URL）、node2=6394、node3=6395；
 *   - 两个真实 API 进程均配置 CACHE_LOCK_BACKEND=redlock + CACHE_REDLOCK_URLS=三节点；
 *   - MySQL 真实表锁放大回源窗口，root general_log 统计 trips SELECT 次数。
 *
 * 三个场景：
 *   1. 3/3 节点存活：预期 1 leader / 1 次 DB 查询 / 9 LOCK_WAIT；
 *   2. 2/3 节点存活（停 node3）：多数派仍在，预期仍 1 leader / 1 次 DB 查询；
 *   3. 1/3 节点存活（再停 node2）：Redlock 拿不到多数派 -> 抛 REDIS_UNAVAILABLE ->
 *      API 记录 cache_lock_unavailable 并降级到进程内 single-flight -> 两个实例各 1 个 leader / 2 次 DB 查询。
 *
 * 产出：evidence/redlock-verification.md、evidence/raw/redlock-verification.json
 * 运行：npm run exp:redlock
 */

const fs = require('fs');
const path = require('path');
const {
  ROOT, sleep, waitForHttp, startApi, stopApi, readJsonl,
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

const NODE_PORTS = [6393, 6394, 6395];
const API_A_PORT = 3033;
const API_B_PORT = 3034;
const REPORT_PATH = path.join(ROOT, 'evidence', 'redlock-verification.md');
const RAW_PATH = path.join(ROOT, 'evidence', 'raw', 'redlock-verification.json');
const TAG = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CONTAINERS = NODE_PORTS.map((_, i) => `zl-exp-redlock-${i + 1}-${TAG}`);

function apiEnv() {
  return {
    REDIS_URL: `redis://127.0.0.1:${NODE_PORTS[0]}`,
    CACHE_TTL_SECONDS: '60',
    CACHE_COALESCE: '1',
    CACHE_DISTRIBUTED_LOCK: '1',
    CACHE_LOCK_BACKEND: 'redlock',
    CACHE_REDLOCK_URLS: NODE_PORTS.map((p) => `redis://127.0.0.1:${p}`).join(','),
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

function countEvents(procs, event) {
  let n = 0;
  for (const p of procs) n += readJsonl(p.logFile).filter((e) => e.event === event).length;
  return n;
}

const EVENT_NAMES = ['cache_lock_unavailable', 'cache_lock_timeout', 'redlock_node_error', 'cache_fill_failed'];

function snapshotEvents(procs) {
  const out = {};
  for (const name of EVENT_NAMES) out[name] = countEvents(procs, name);
  return out;
}

function eventDeltas(before, after) {
  const out = {};
  for (const name of EVENT_NAMES) out[name] = after[name] - before[name];
  return out;
}

async function clearKeys(admins, alive) {
  for (const i of alive) {
    try {
      if (i === 0) await admins[i].del(CACHE_KEY);
      await admins[i].del(LOCK_KEY);
    } catch (_) { /* ignore */ }
  }
  await sleep(120);
}

async function lockResidue(admins, alive) {
  const out = {};
  for (const i of alive) {
    try {
      out[`node${i + 1}`] = await admins[i].get(LOCK_KEY);
    } catch (err) {
      out[`node${i + 1}`] = `ERROR:${err.message}`;
    }
  }
  return out;
}

async function runBurst({ ctx, alive, clearCacheOnNode1 = true }) {
  for (const i of alive) {
    if (i === 0) await ctx.admins[i].del(CACHE_KEY);
    await ctx.admins[i].del(LOCK_KEY);
  }
  await sleep(120);
  const beforeEvents = snapshotEvents(ctx.procs);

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
  await sleep(180);
  const afterEvents = snapshotEvents(ctx.procs);
  return {
    wall_ms: wallMs,
    summary: harness.summarizeResponses(responses, LIMIT),
    db_trips_queries: dbQueries,
    log_event_deltas: eventDeltas(beforeEvents, afterEvents),
    responses: responses.map((r) => ({
      status: r.status, x_cache: r.x_cache, meta_cache: r.meta_cache, singleflight: r.singleflight,
      rows: r.rows, request_id: r.request_id, error_code: r.error_code, ms: r.ms,
    })),
    residue_after: await lockResidue(ctx.admins, alive),
  };
}

function buildMarkdown(report) {
  const s1 = report.scenarios.all_three;
  const s2 = report.scenarios.two_of_three;
  const s3 = report.scenarios.one_of_three;
  const lines = [];
  lines.push('# Redlock 实测：3 个独立 Redis 主节点下，容忍 1 个节点故障、多数派失联时降级');
  lines.push('');
  lines.push(`> 由 \`npm run exp:redlock\` 在 ${report.generated_at} 真实执行并自动写入本文件；原始数据见 \`evidence/raw/redlock-verification.json\`。`);
  lines.push('> 3 个独立 `redis:7-alpine` 临时容器（无主从复制）、2 个真实 API 进程；MySQL 表锁放大回源窗口，`general_log` 统计真实 trips SELECT 次数。');
  lines.push('');
  lines.push('## 1. 测试设计');
  lines.push('');
  lines.push('- 节点：`node1=127.0.0.1:6393`（同时作为业务缓存 `REDIS_URL`）、`node2=6394`、`node3=6395`；三个都是独立 Redis 主节点，无复制关系。');
  lines.push('- 锁实现：`mysql-api/lib/redlock.js`（`createRedlock`：向 3 个节点 `SET key token NX PX ttl`，成功数 ≥ quorum=2 且剩余有效期 > 0 才算加锁成功；失败时回滚已写入的部分锁；多节点可用性不足时抛 `REDIS_UNAVAILABLE`）。');
  lines.push('- API 配置：`CACHE_DISTRIBUTED_LOCK=1`、`CACHE_LOCK_BACKEND=redlock`、`CACHE_REDLOCK_URLS=redis://127.0.0.1:6393,redis://127.0.0.1:6394,redis://127.0.0.1:6395`；锁参数 `TTL=9000ms`、`WAIT=7000ms`、`MYSQL_QUERY_TIMEOUT_MS=5000`。');
  lines.push(`- 每场景 ${CONCURRENCY} 并发（两个实例交替各 5 个），先 \`LOCK TABLES trips WRITE, shuttle_routes READ\` 保持约 ${HOLD_MS} ms 放大“leader 已持锁、缓存未回填”窗口，再解锁；用 root \`general_log(TABLE)\` 统计 trips SELECT 次数。`);
  lines.push('- 场景顺序：`3/3 节点存活` → 停 `node3` 后 `2/3 节点存活` → 再停 `node2` 后 `1/3 节点存活`（只剩同时承载缓存的 node1）。每个场景结束后检查存活节点锁键残留并统计 API 日志事件增量。');
  lines.push('');
  lines.push('## 2. 结果总表');
  lines.push('');
  lines.push('| 场景 | 存活节点 | 请求数 | HTTP 200 / 20 条 | X-Cache（MISS / LOCK_WAIT / COALESCED） | MySQL trips 查询 | meta.singleflight 分布 | 结论 |');
  lines.push('| --- | --- | ---: | --- | --- | ---: | --- | --- |');
  const row = (label, sc, aliveCount, aliveLabel, note) => {
    const x = sc.summary.x_cache;
    const sf = Object.entries(sc.summary.singleflight).map(([k, v]) => `${k}:${v}`).join(', ');
    lines.push(`| ${label} | ${aliveLabel} | ${sc.summary.total} | ${sc.summary.http_200} / ${sc.summary.rows_expected} | ${x.MISS} / ${x.LOCK_WAIT} / ${x.COALESCED} | **${sc.db_trips_queries}** | ${sf} | ${note} |`);
  };
  row('3/3 全存活', s1, 3, '3/3', 'Redlock 正常：仅 1 个 leader 回源');
  row('2/3（停 node3）', s2, 2, '2/3', '仍达多数派：1 个 leader 回源，容忍 1 节点故障');
  row('1/3（再停 node2）', s3, 1, '1/3', '无多数派：降级进程内 single-flight，两实例各 1 次回源');
  lines.push('');
  lines.push('补充核对：');
  lines.push('');
  lines.push('| 场景 | `cache_lock_unavailable` 日志增量 | `cache_lock_timeout` 增量 | `redlock_node_error` 增量 | `cache_fill_failed` 增量 | 存活节点锁残留 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
  for (const [label, sc] of [['3/3', s1], ['2/3', s2], ['1/3', s3]]) {
    const d = sc.log_event_deltas;
    const residue = Object.entries(sc.residue_after).map(([k, v]) => `${k}=${v === null ? 'null' : v}`).join(', ');
    lines.push(`| ${label} | ${d.cache_lock_unavailable} | ${d.cache_lock_timeout} | ${d.redlock_node_error} | ${d.cache_fill_failed} | ${residue} |`);
  }
  lines.push('');
  lines.push('## 3. 解读');
  lines.push('');
  lines.push(`1. **3/3 与 2/3 都有保护**：3 节点全存活时 10 并发只产生 ${s1.summary.x_cache.MISS} 个 leader、${s1.db_trips_queries} 次 MySQL 查询；停掉 node3 后，剩余 2 节点仍满足 quorum=2，结果仍是 **${s2.summary.x_cache.MISS} 个 leader、${s2.db_trips_queries} 次 DB 查询**、${s2.summary.x_cache.LOCK_WAIT} 个 \`LOCK_WAIT\`，且没有 \`cache_lock_unavailable\` 日志。`);
  lines.push(`2. **1/3 时失去保护但不把请求挂死**：再停 node2 后仅剩 1 个节点，Redlock 无法凑够多数派，所有请求抛 \`CACHE_LOCK_UNAVAILABLE\` 并记录 \`cache_lock_unavailable\`（增量 ${s3.log_event_deltas.cache_lock_unavailable}），API 按设计降级到进程内 single-flight：两个实例各自产生 1 个 leader，合计 **${s3.summary.x_cache.MISS} 个 MISS + ${s3.summary.x_cache.COALESCED} 个 COALESCED、${s3.db_trips_queries} 次 trips 查询**，所有请求仍返回 HTTP 200 与 ${LIMIT} 条数据。`);
  lines.push('3. **Redlock 解决的是单节点/单主故障容忍，不是无限容错**：3 节点只能容忍 1 个节点不可用；多数派失联时本实现选择“降级保可用”（回源次数放大但接口不失败），若业务要求此时 fail-closed 或继续强互斥，需在调用方另行处理（例如返回 503 或接数据库/fencing 校验）。');
  lines.push('4. **与主从切换的对比**：`evidence/redis-lock-failover.md` 证明单实例/主从锁在异步复制窗口内主库故障时会丢锁（2 个 leader）；Redlock 用多个独立主节点多数派降低对单个主节点的依赖，但仍有经典边界——时钟漂移、GC/进程停顿超过锁有效期时可能双持锁，写路径应叠加 fencing token；且若 Redlock 的“节点”本身仍是异步主从，每个节点的故障切换窗口仍可能影响多数派结果。');
  lines.push('5. **对当前读路径的建议**：若只是减少同一热 key 的重复回源、丢锁最多多查一次 MySQL，单实例 Redis 锁 + 降级已够用（当前默认）；若团队希望 Redis 单节点故障时仍保持回源合并，则启用 `CACHE_LOCK_BACKEND=redlock` 并部署 ≥3 个独立 Redis 主节点（奇数个），同时把多数派失联时的降级/告警纳入监控。');
  lines.push('');
  lines.push('## 4. 边界与未覆盖项');
  lines.push('');
  lines.push('- 单机 Docker Desktop 回环、3 个容器共享 CPU；并发 10、表锁 800 ms 为受控参数，不代表生产 QPS 与网络时延。');
  lines.push('- 节点下线用 `docker rm -f` 直接移除容器（立即断连、内存数据丢失）；未验证节点重启后锁残留（TTL 内可能残留，token 比较释放不会误删）与网络分区恢复场景。');
  lines.push('- 未模拟时钟跳变、GC 停顿、锁续期；Redlock 的有效期扣除了 `clockDriftFactor=0.01`（90ms）的漂移余量，但没有真实时钟故障注入。');
  lines.push('- 缓存数据仍在 node1（与锁节点之一同机）；1/3 场景下 node1 存活所以缓存读写正常；若 node1 单独故障，则缓存与多数派同时不可用，属于另一类故障组合，未单列。');
  lines.push('- 引擎的 `CACHE_LOCK_BACKEND=redlock` 要求至少 3 个 URL；当前 Compose 默认仍是单实例 `redis` 后端，不改变生产默认。');
  lines.push('');
  lines.push('## 5. 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('npm test                  # 含 tests/redlock.test.js');
  lines.push('npm run exp:redlock');
  lines.push('```');
  lines.push('');
  lines.push('## 6. 机器可读摘要');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify({
    generated_at: report.generated_at,
    concurrency: report.concurrency,
    hold_ms: report.hold_ms,
    nodes: report.nodes,
    quorum: report.quorum,
    scenarios: Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, {
      alive_nodes: v.alive_nodes,
      summary: v.summary,
      db_trips_queries: v.db_trips_queries,
      log_event_deltas: v.log_event_deltas,
      residue_after: v.residue_after,
    }])),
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
  const admins = [];
  const procs = [];
  let lockConn = null;
  let queryLog = null;

  console.log(`[exp:redlock] 启动 3 个独立 Redis 容器（${CONTAINERS.join(', ')}）...`);
  try {
    for (let i = 0; i < CONTAINERS.length; i += 1) {
      await harness.runRedisContainer({ name: CONTAINERS[i], hostPort: NODE_PORTS[i] });
    }
    for (const port of NODE_PORTS) admins.push(await harness.waitRedisReady(port));

    const nodeInfo = [];
    for (let i = 0; i < admins.length; i += 1) {
      const info = await harness.redisInfoReplication(admins[i]);
      const role = (/role:(\w+)/.exec(info) || [])[1] || 'unknown';
      nodeInfo.push({ name: `node${i + 1}`, port: NODE_PORTS[i], role });
    }

    lockConn = await harness.createRootConnection();
    const logConn = await harness.createRootConnection();
    queryLog = harness.createQueryLog(logConn);

    const apiA = startApi({ port: API_A_PORT, tag: 'redlock-a', env: apiEnv() });
    const apiB = startApi({ port: API_B_PORT, tag: 'redlock-b', env: apiEnv() });
    procs.push(apiA, apiB);
    await Promise.all([
      waitApi(`http://127.0.0.1:${API_A_PORT}`),
      waitApi(`http://127.0.0.1:${API_B_PORT}`),
    ]);

    const ctx = {
      admins, apiA: `http://127.0.0.1:${API_A_PORT}`, apiB: `http://127.0.0.1:${API_B_PORT}`,
      lockConn, queryLog, procs,
    };

    console.log('[exp:redlock] 场景 1：3/3 节点存活...');
    const allThree = await runBurst({ ctx, alive: [0, 1, 2] });

    console.log('[exp:redlock] 场景 2：停 node3，2/3 节点存活...');
    await harness.rmContainer(CONTAINERS[2]);
    await sleep(350);
    const twoOfThree = await runBurst({ ctx, alive: [0, 1] });

    console.log('[exp:redlock] 场景 3：再停 node2，1/3 节点存活...');
    await harness.rmContainer(CONTAINERS[1]);
    await sleep(350);
    const oneOfThree = await runBurst({ ctx, alive: [0] });

    const checks = {
      three_of_three_all_http_200: allThree.summary.http_200 === CONCURRENCY,
      three_of_three_all_rows_20: allThree.summary.rows_expected === CONCURRENCY,
      three_of_three_unique_request_ids: allThree.summary.unique_request_ids === CONCURRENCY,
      three_of_three_single_leader_one_db_query: allThree.summary.x_cache.MISS === 1 && allThree.db_trips_queries === 1,
      three_of_three_followers_lock_wait: allThree.summary.x_cache.LOCK_WAIT === CONCURRENCY - 1,
      three_of_three_no_lock_residue: Object.values(allThree.residue_after).every((v) => v === null),
      two_of_three_all_http_200: twoOfThree.summary.http_200 === CONCURRENCY,
      two_of_three_all_rows_20: twoOfThree.summary.rows_expected === CONCURRENCY,
      two_of_three_unique_request_ids: twoOfThree.summary.unique_request_ids === CONCURRENCY,
      two_of_three_still_single_leader_one_db_query: twoOfThree.summary.x_cache.MISS === 1 && twoOfThree.db_trips_queries === 1,
      two_of_three_followers_lock_wait: twoOfThree.summary.x_cache.LOCK_WAIT === CONCURRENCY - 1,
      two_of_three_no_unavailable_logs: twoOfThree.log_event_deltas.cache_lock_unavailable === 0,
      two_of_three_no_timeout_logs: twoOfThree.log_event_deltas.cache_lock_timeout === 0,
      two_of_three_no_lock_residue_alive: Object.values(twoOfThree.residue_after).every((v) => v === null),
      one_of_three_all_http_200: oneOfThree.summary.http_200 === CONCURRENCY,
      one_of_three_all_rows_20: oneOfThree.summary.rows_expected === CONCURRENCY,
      one_of_three_unique_request_ids: oneOfThree.summary.unique_request_ids === CONCURRENCY,
      one_of_three_degrades_to_local_leaders: oneOfThree.summary.x_cache.MISS === 2
        && oneOfThree.summary.x_cache.COALESCED === CONCURRENCY - 2
        && oneOfThree.db_trips_queries === 2,
      one_of_three_unavailable_logged: oneOfThree.log_event_deltas.cache_lock_unavailable >= 1,
      one_of_three_no_local_lock_meta: Object.values(oneOfThree.summary.singleflight).length === 1
        && oneOfThree.summary.singleflight.none === CONCURRENCY,
      one_of_three_no_lock_residue_alive: Object.values(oneOfThree.residue_after).every((v) => v === null),
      general_log_equals_miss_3of3: allThree.db_trips_queries === allThree.summary.x_cache.MISS,
      general_log_equals_miss_2of3: twoOfThree.db_trips_queries === twoOfThree.summary.x_cache.MISS,
      general_log_equals_miss_1of3: oneOfThree.db_trips_queries === oneOfThree.summary.x_cache.MISS,
    };
    const expectations = {
      redlock_works_with_all_nodes: allThree.db_trips_queries === 1,
      redlock_tolerates_one_node_down: twoOfThree.db_trips_queries === 1,
      redlock_loses_protection_without_quorum: oneOfThree.db_trips_queries === 2 && oneOfThree.summary.x_cache.COALESCED === CONCURRENCY - 2,
      degradation_keeps_availability: oneOfThree.summary.http_200 === CONCURRENCY,
    };
    const pass = Object.values(checks).every(Boolean) && Object.values(expectations).every(Boolean);

    const report = {
      generated_at: generatedAt,
      concurrency: CONCURRENCY,
      hold_ms: HOLD_MS,
      nodes: nodeInfo,
      quorum: Math.floor(NODE_PORTS.length / 2) + 1,
      scenarios: {
        all_three: allThree,
        two_of_three: twoOfThree,
        one_of_three: oneOfThree,
      },
      checks,
      expectations,
      pass,
    };
    fs.mkdirSync(path.dirname(RAW_PATH), { recursive: true });
    fs.writeFileSync(RAW_PATH, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(REPORT_PATH, buildMarkdown(report), 'utf8');

    console.log('[exp:redlock] wrote', REPORT_PATH);
    console.log(JSON.stringify({
      nodes: nodeInfo,
      quorum: report.quorum,
      scenarios: Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, {
        summary: v.summary, db: v.db_trips_queries, events: v.log_event_deltas, residue: v.residue_after,
      }])),
      checks,
      expectations,
      pass,
    }, null, 2));
    if (!pass) process.exitCode = 1;
  } finally {
    for (const proc of procs) { try { await stopApi(proc); } catch (_) { /* ignore */ } }
    try { if (lockConn) await lockConn.end(); } catch (_) { /* ignore */ }
    try { if (queryLog) await queryLog.close(); } catch (_) { /* ignore */ }
    for (const admin of admins) { try { await admin.quit(); } catch (_) { /* ignore */ } }
    for (const name of CONTAINERS) await harness.rmContainer(name);
  }
}

main().catch((err) => {
  console.error('[exp:redlock] FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
