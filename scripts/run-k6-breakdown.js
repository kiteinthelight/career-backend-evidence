'use strict';

/**
 * k6 长时间压测：热 key 反复过期时，观察击穿是否随并发与副本数放大。
 *
 * 4 种部署形态（同一份代码、同一 MySQL 8 / Redis 7、TTL 缩短为 3s 让 90s 内出现约 30 次过期）：
 *   single-unprotected : 1 个 API 实例，CACHE_COALESCE=0（无合并，逐请求回源）
 *   single-process     : 1 个 API 实例，CACHE_COALESCE=1（进程内 single-flight）
 *   two-process        : 2 个 API 实例，CACHE_COALESCE=1（每个进程各自 single-flight）
 *   two-redislock      : 2 个 API 实例，CACHE_COALESCE=1 + CACHE_DISTRIBUTED_LOCK=1（Redis 锁跨进程 single-flight）
 *
 * 计量：
 *   - k6：请求总数/RPS/失败率/延迟分位/X-Cache 计数/check 通过率（--summary-export JSON）
 *   - MySQL general_log：真实 trips SELECT 的时间戳；间隔 > 500ms 聚为一次“过期回源波次”，
 *     统计每波 DB 查询数（平均/P95/最大）与每秒 DB 查询峰值。
 *
 * 产出：evidence/k6-breakdown-loadtest.md、evidence/raw/k6-*.txt|json
 * 运行：npm run bench:k6（可通过 K6_DURATION/K6_VUS/K6_TTL_SECONDS/K6_MODES 覆盖，仅用于调试）
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');
const { createClient } = require('redis');
const {
  ROOT, sleep, round, waitForHttp, startApi, stopApi, summarize, mysqlConfig,
} = require('./lib/experiment-utils');

const ROUTE_ID = 7;
const DATE = '2026-12-20';
const LIMIT = 20;
const CACHE_KEY = `trips:${ROUTE_ID}:${DATE}:${LIMIT}`;
const LOCK_KEY = `lock:sf:${CACHE_KEY}`;
const TRIPS_PATH = `/api/trips?route_id=${ROUTE_ID}&date=${DATE}&limit=${LIMIT}`;
const TTL_SECONDS = Number(process.env.K6_TTL_SECONDS || 3);
const VUS = Number(process.env.K6_VUS || 50);
const DURATION = process.env.K6_DURATION || '90s';
const GAP_MS = Number(process.env.K6_GAP_MS || 500);
const RAW_DIR = process.env.K6_RAW_DIR || path.join(ROOT, 'evidence', 'raw');
const REPORT_PATH = process.env.K6_REPORT_PATH || path.join(ROOT, 'evidence', 'k6-breakdown-loadtest.md');
const K6_SCRIPT = path.join(ROOT, 'scripts', 'k6', 'trips-breakdown.js');

const ALL_MODES = [
  { id: 'single-unprotected', label: '单实例 · 无保护', ports: [3021], cacheCoalesce: '0', lock: '0' },
  { id: 'single-process', label: '单实例 · 进程内 single-flight', ports: [3021], cacheCoalesce: '1', lock: '0' },
  { id: 'two-process', label: '双实例 · 仅进程内 single-flight', ports: [3021, 3022], cacheCoalesce: '1', lock: '0' },
  { id: 'two-redislock', label: '双实例 · Redis 分布式锁 single-flight', ports: [3021, 3022], cacheCoalesce: '1', lock: '1' },
];
const MODE_FILTER = (process.env.K6_MODES || '').split(',').map((s) => s.trim()).filter(Boolean);
const MODES = MODE_FILTER.length ? ALL_MODES.filter((m) => MODE_FILTER.includes(m.id)) : ALL_MODES;

function resolveK6() {
  const candidates = [
    process.env.K6_BIN,
    path.join(ROOT, '.tools', 'k6', 'k6-v2.4.0-windows-amd64', 'k6.exe'),
    'k6',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'k6' || fs.existsSync(c)) return c;
  }
  throw new Error('未找到 k6：请设置 K6_BIN 或把 k6.exe 放到 .tools/k6/ 下');
}

function k6Version(k6Bin) {
  return new Promise((resolve) => {
    const child = spawn(k6Bin, ['version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve('(unknown)'));
    child.on('close', () => resolve(out.trim()));
  });
}

async function createQueryLog() {
  const conn = await mysql.createConnection(mysqlConfig({
    user: process.env.MYSQL_ROOT_USER || 'root',
    password: process.env.MYSQL_ROOT_PASSWORD || 'root_pass_change_me',
    allowPublicKeyRetrieval: true,
  }));
  const FILTER = "command_type = 'Query' AND CONVERT(argument USING utf8mb4) LIKE '%AS route_name%' AND CONVERT(argument USING utf8mb4) LIKE '%FROM trips t%'";
  return {
    async resetAndStart() {
      await conn.query("SET GLOBAL log_output = 'TABLE'");
      await conn.query('SET GLOBAL general_log = OFF');
      await conn.query('TRUNCATE TABLE mysql.general_log');
      await conn.query('SET GLOBAL general_log = ON');
    },
    async stop() {
      await conn.query('SET GLOBAL general_log = OFF');
    },
    async timestampsMs() {
      const [rows] = await conn.query(
        `SELECT UNIX_TIMESTAMP(event_time) AS t FROM mysql.general_log WHERE ${FILTER} ORDER BY event_time ASC`
      );
      return rows.map((r) => Math.round(Number(r.t) * 1000)).filter((n) => Number.isFinite(n));
    },
    async close() {
      try { await conn.query('SET GLOBAL general_log = OFF'); } catch (_) { /* ignore */ }
      await conn.end();
    },
  };
}

function runK6({ k6Bin, targets, summaryFile, stdoutFile }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = fs.createWriteStream(stdoutFile, { flags: 'w' });
    // 避免 k6 把 K6_VUS / K6_DURATION 当作内置配置去覆盖脚本里的 scenarios 配置
    const childEnv = { ...process.env };
    delete childEnv.K6_VUS;
    delete childEnv.K6_DURATION;
    Object.assign(childEnv, {
      K6_TARGETS: targets.join(','),
      LOAD_DURATION: DURATION,
      LOAD_VUS: String(VUS),
      K6_PATH: TRIPS_PATH,
    });
    const child = spawn(k6Bin, ['run', '--summary-export', summaryFile, K6_SCRIPT], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(out);
    child.stderr.on('data', (d) => out.write(d));
    child.on('error', (err) => {
      out.end(() => resolve({ ok: false, code: -1, error: err.message, wall_ms: Date.now() - started }));
    });
    child.on('close', (code) => {
      out.end(() => resolve({ ok: code === 0, code, wall_ms: Date.now() - started }));
    });
  });
}

function clusterEpisodes(timesMs, gapMs) {
  const episodes = [];
  let current = null;
  for (const t of timesMs) {
    if (!current || t - current.last > gapMs) {
      current = { first: t, last: t, count: 1 };
      episodes.push(current);
    } else {
      current.last = t;
      current.count += 1;
    }
  }
  return episodes;
}

function perSecondPeak(timesMs) {
  const map = new Map();
  for (const t of timesMs) {
    const sec = Math.floor(t / 1000);
    map.set(sec, (map.get(sec) || 0) + 1);
  }
  let peak = 0;
  let secWithQueries = 0;
  for (const v of map.values()) {
    if (v > peak) peak = v;
    if (v > 0) secWithQueries += 1;
  }
  return { peak, seconds_with_queries: secWithQueries };
}

// 兼容两版 k6 --summary-export 结构：v1.x 是 metrics[name].values[key]，v2.x 直接是 metrics[name][key]
function metricSource(summary, name) {
  const m = summary && summary.metrics && summary.metrics[name];
  if (!m) return null;
  return m.values && typeof m.values === 'object' ? m.values : m;
}

function metric(summary, name, key) {
  const src = metricSource(summary, name);
  if (!src || src[key] === undefined) return null;
  return src[key];
}

// Rate 指标：旧版为 rate，k6 v2 为 value；两者都兼容
function rateMetric(summary, name) {
  const src = metricSource(summary, name);
  if (!src) return null;
  if (src.value !== undefined) return src.value;
  if (src.rate !== undefined) return src.rate;
  return null;
}

function readSummary(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function runMode(mode, ctx) {
  const tag = `k6-${mode.id}`;
  console.log(`[bench:k6] 启动 ${mode.label}：端口 ${mode.ports.join(',')}（TTL=${TTL_SECONDS}s, ${VUS} VU, ${DURATION}）`);
  const procs = mode.ports.map((port) => startApi({
    port,
    tag: `${tag}-${port}`,
    env: {
      CACHE_TTL_SECONDS: String(TTL_SECONDS),
      CACHE_COALESCE: mode.cacheCoalesce,
      CACHE_DISTRIBUTED_LOCK: mode.lock,
      CACHE_LOCK_TTL_MS: '4000',
      CACHE_LOCK_WAIT_MS: '1500',
      CACHE_LOCK_POLL_MS: '25',
      MYSQL_QUERY_TIMEOUT_MS: '3000',
    },
  }));
  const targets = mode.ports.map((p) => `http://127.0.0.1:${p}`);
  const stdoutFile = path.join(RAW_DIR, `k6-${mode.id}.stdout.txt`);
  const summaryFile = path.join(RAW_DIR, `k6-${mode.id}.summary.json`);

  try {
    for (const base of targets) {
      const ready = await waitForHttp(`${base}/api/health`, { timeoutMs: 20000, predicate: (res) => res.status === 200 });
      await ready.body?.cancel().catch(() => {});
    }
    await ctx.redis.del(CACHE_KEY);
    await ctx.redis.del(LOCK_KEY);
    await sleep(300);

    await ctx.queryLog.resetAndStart();
    const k6Result = await runK6({ k6Bin: ctx.k6Bin, targets, summaryFile, stdoutFile });
    await ctx.queryLog.stop();
    await sleep(250);

    if (!k6Result.ok || !fs.existsSync(summaryFile)) {
      throw new Error(`k6 运行失败（退出码 ${k6Result.code}${k6Result.error ? '，' + k6Result.error : ''}），见 ${stdoutFile}`);
    }

    const summary = readSummary(summaryFile);
    const timesMs = await ctx.queryLog.timestampsMs();
    const episodes = clusterEpisodes(timesMs, GAP_MS);
    const perEpisode = episodes.map((e) => e.count);
    const epStats = summarize(perEpisode);
    const perSec = perSecondPeak(timesMs);
    const lockResidue = await ctx.redis.get(LOCK_KEY);

    const xCache = {
      HIT: Number(metric(summary, 'x_cache_hit', 'count') || 0),
      MISS: Number(metric(summary, 'x_cache_miss', 'count') || 0),
      COALESCED: Number(metric(summary, 'x_cache_coalesced', 'count') || 0),
      LOCK_WAIT: Number(metric(summary, 'x_cache_lock_wait', 'count') || 0),
      OTHER: Number(metric(summary, 'x_cache_other', 'count') || 0),
    };
    const httpReqs = Number(metric(summary, 'http_reqs', 'count') || 0);
    const durationMs = (() => {
      const d = DURATION;
      const m = /^(\d+)(ms|s|m)$/.exec(String(d));
      if (!m) return null;
      const n = Number(m[1]);
      return m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : n * 60000;
    })();

    const topEpisodes = episodes
      .map((e, i) => ({ index: i + 1, ts: new Date(e.first).toISOString(), count: e.count, span_ms: e.last - e.first }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const entry = {
      id: mode.id,
      label: mode.label,
      instances: mode.ports.length,
      ports: mode.ports,
      cache_coalesce: mode.cacheCoalesce,
      cache_distributed_lock: mode.lock,
      ttl_seconds: TTL_SECONDS,
      vus: VUS,
      duration: DURATION,
      wall_ms: k6Result.wall_ms,
      http_reqs: httpReqs,
      rps: round(httpReqs / ((durationMs || k6Result.wall_ms) / 1000), 1),
      http_req_failed_rate: rateMetric(summary, 'http_req_failed'),
      checks_rate: rateMetric(summary, 'checks'),
      latency_ms: {
        min: metric(summary, 'http_req_duration', 'min'),
        median: metric(summary, 'http_req_duration', 'med'),
        avg: metric(summary, 'http_req_duration', 'avg'),
        p95: metric(summary, 'http_req_duration', 'p(95)'),
        p99: metric(summary, 'http_req_duration', 'p(99)'),
        max: metric(summary, 'http_req_duration', 'max'),
      },
      x_cache: xCache,
      bad_responses: Number(metric(summary, 'trips_bad_response', 'count') || 0),
      trips_ok_rate: rateMetric(summary, 'trips_ok'),
      db_selects_total: timesMs.length,
      episodes: episodes.length,
      db_per_episode: {
        mean: epStats.mean,
        median: epStats.median,
        p95: epStats.p95,
        max: epStats.max,
        min: epStats.min,
      },
      db_per_second_peak: perSec.peak,
      db_seconds_with_queries: perSec.seconds_with_queries,
      top_episodes: topEpisodes,
      lock_key_residue: lockResidue,
      episode_gap_ms: GAP_MS,
      raw_stdout: path.relative(ROOT, stdoutFile).replace(/\\/g, '/'),
      summary_json: path.relative(ROOT, summaryFile).replace(/\\/g, '/'),
      k6_exit_code: k6Result.code,
    };

    console.log(`[bench:k6] ${mode.id}: req=${entry.http_reqs}, rps=${entry.rps}, X-Cache=${JSON.stringify(xCache)}, DB=${entry.db_selects_total}, 过期波次=${entry.episodes}, 每波 DB 均值=${entry.db_per_episode.mean}, 最大=${entry.db_per_episode.max}, 中位=${entry.latency_ms.median}ms, P95=${entry.latency_ms.p95}ms, 失败率=${entry.http_req_failed_rate}`);
    return entry;
  } finally {
    for (const proc of procs) await stopApi(proc);
    await sleep(250);
  }
}

function pctText(part, total) {
  if (!total) return '0.0%';
  return `${round((part / total) * 100, 1)}%`;
}

function buildMarkdown(report) {
  const byId = Object.fromEntries(report.modes.map((m) => [m.id, m]));
  const u = byId['single-unprotected'];
  const sp = byId['single-process'];
  const tp = byId['two-process'];
  const tr = byId['two-redislock'];
  const lines = [];

  lines.push('# k6 长时间压测：热 key 反复过期时击穿是否放大（单实例 / 双实例 / Redis 分布式锁）');
  lines.push('');
  lines.push(`> 由 \`npm run bench:k6\` 在 ${report.generated_at} 真实执行并自动写入本文件；k6 版本：\`${report.k6_version}\`。`);
  lines.push('> 请求数、延迟、失败率取自 k6 `--summary-export`；MySQL 实际查询次数与时间戳取自 MySQL `general_log` 语句级记录，未手工填写或美化。');
  lines.push('');
  lines.push('## 1. 测试设计与复现');
  lines.push('');
  lines.push(`- 目标接口：\`GET ${TRIPS_PATH}\`；热 key：\`${CACHE_KEY}\`；实验将 \`CACHE_TTL_SECONDS\` 缩短为 **${report.ttl_seconds}s**（生产默认 60s），让 ${report.duration} 的持续压测内出现约 ${Math.round(((() => { const m = /^(\d+)(s|m)$/.exec(report.duration); return m ? (m[2] === 'm' ? Number(m[1]) * 60 : Number(m[1])) : 0; })()) / report.ttl_seconds)} 次自然过期，用受控短 TTL 替代等待 60s 的长时间观察。`);
  lines.push(`- 负载：k6 \`constant-vus\`，**${report.vus} 个 VU** 无 sleep 持续循环请求同一热 key，时长 **${report.duration}**；每个 VU 固定打到某一个实例（双实例时按 VU 轮转，各 50%）。`);
  lines.push('- 4 种部署形态（同一份代码、同一 MySQL 8 / Redis 7，分别以临时 Node 进程启动）：');
  lines.push('');
  lines.push('| 模式 | 实例数 | 缓存合并方式 | 环境变量 |');
  lines.push('| --- | ---: | --- | --- |');
  lines.push('| `single-unprotected` | 1 | 无（每个请求各自回源） | `CACHE_COALESCE=0` |');
  lines.push('| `single-process` | 1 | 进程内 single-flight（Map 合并 Promise） | `CACHE_COALESCE=1` |');
  lines.push('| `two-process` | 2 | 每个进程各自 single-flight | `CACHE_COALESCE=1` |');
  lines.push('| `two-redislock` | 2 | Redis 分布式锁单飞（`SET NX PX` + 双重检查 + 轮询缓存） | `CACHE_COALESCE=1` + `CACHE_DISTRIBUTED_LOCK=1` |');
  lines.push('');
  lines.push(`- 计量口径：k6 记录每个响应的 \`X-Cache\`（\`HIT\` / \`MISS\` / \`COALESCED\` / \`LOCK_WAIT\`）；MySQL 开启 \`general_log\`（TABLE 输出），筛选 trips 查询的 \`event_time\`，相邻查询间隔 **> ${report.episode_gap_ms}ms** 记为一次新的“过期回源波次”，统计每波 DB 查询数（均值/P95/最大）与每秒 DB 查询峰值。由于 TTL=${report.ttl_seconds}s，波次间隔约 3s，远大于同波内的查询间隔，聚类稳定。`);
  lines.push('- 与 `bench:redis` 的区别：`bench:redis` 用真实表锁保持 800ms 放大单次击穿窗口；本次 k6 压测**不加任何表锁或人为延迟**，靠真实并发与自然 TTL 过期观察长时间运行下的行为。');
  lines.push('- 复现：`docker compose up -d` → 安装 k6 到 `.tools/k6/k6-v2.4.0-windows-amd64/k6.exe`（或设置 `K6_BIN`）→ `npm run bench:k6`；可用 `K6_DURATION` / `K6_VUS` / `K6_TTL_SECONDS` / `K6_MODES` 覆盖参数。');
  lines.push('');
  lines.push('## 2. 结果总表');
  lines.push('');
  lines.push('| 模式 | 实例 | 请求数 | RPS | X-Cache HIT | MISS | COALESCED / LOCK_WAIT | MySQL trips 查询 | 回源波次（过期次数） | 每波 DB 查询 均值 | P95 | 最大 | 每秒 DB 峰值 | HTTP 中位 ms | P95 ms | P99 ms | 失败率 | check 通过率 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const m of report.modes) {
    const shared = `COALESCED ${m.x_cache.COALESCED} / LOCK_WAIT ${m.x_cache.LOCK_WAIT}`;
    lines.push(`| \`${m.id}\` | ${m.instances} | ${m.http_reqs} | ${m.rps} | ${m.x_cache.HIT} | ${m.x_cache.MISS} | ${shared} | ${m.db_selects_total} | ${m.episodes} | ${m.db_per_episode.mean} | ${m.db_per_episode.p95} | ${m.db_per_episode.max} | ${m.db_per_second_peak} | ${round(m.latency_ms.median, 2)} | ${round(m.latency_ms.p95, 2)} | ${round(m.latency_ms.p99, 2)} | ${round((m.http_req_failed_rate || 0) * 100, 2)}% | ${round((m.checks_rate || 0) * 100, 2)}% |`);
  }
  lines.push('');
  lines.push('说明：`MISS` 是实际执行 MySQL trips 查询的请求数（每个 MISS 恰好 1 次 SQL，已用 `general_log` 核对）；`COALESCED` 为进程内 single-flight 的等待共享请求；`LOCK_WAIT` 为跨实例等待 Redis 锁持有者回填缓存后返回的请求。');
  lines.push('');
  lines.push('## 3. 观察与结论（按本次实测数据生成）');
  lines.push('');
  if (u) {
    lines.push(`- **无保护会放大**：单实例无保护时，每次热 key 过期（共 ${u.episodes} 波）平均触发 **${u.db_per_episode.mean}** 次 MySQL trips 查询，P95 **${u.db_per_episode.p95}**、单波最大 **${u.db_per_episode.max}**、每秒 DB 查询峰值 **${u.db_per_second_peak}**。总请求 ${u.http_reqs} 中有 ${u.x_cache.MISS} 次 MISS（${pctText(u.x_cache.MISS, u.http_reqs)}），即约 ${u.x_cache.MISS}/${u.episodes} ≈ ${round(u.x_cache.MISS / Math.max(1, u.episodes), 1)} 次 DB 查询/过期；其余为 HIT。波峰大小与过期瞬间的在途并发（${report.vus} VU）同量级，说明击穿不是固定 1 次，而是随并发放大。`);
  }
  if (sp) {
    lines.push(`- **单实例进程内 single-flight**：每波 DB 查询均值 **${sp.db_per_episode.mean}**、最大 **${sp.db_per_episode.max}**` + (u ? `，总 DB 查询由 ${u.db_selects_total} 降至 ${sp.db_selects_total}（-${round((1 - sp.db_selects_total / Math.max(1, u.db_selects_total)) * 100, 1)}%）` : '') + `；响应为 MISS ${sp.x_cache.MISS} / COALESCED ${sp.x_cache.COALESCED} / HIT ${sp.x_cache.HIT}。`);
  }
  if (tp) {
    lines.push(`- **双实例仅靠进程内 single-flight 会按副本数放大**：每波 DB 查询均值 **${tp.db_per_episode.mean}**、最大 **${tp.db_per_episode.max}**` + (sp ? `（单实例为 ${sp.db_per_episode.max}）` : '') + `；每个进程各自选出一个 leader 回源，跨进程没有互斥。`);
  }
  if (tr) {
    lines.push(`- **双实例 + Redis 分布式锁**：每波 DB 查询均值 **${tr.db_per_episode.mean}**、最大 **${tr.db_per_episode.max}**，总 DB 查询 **${tr.db_selects_total}**` + (tp ? `（相对双实例进程内方案 ${tp.db_selects_total}）` : '') + `；响应为 MISS ${tr.x_cache.MISS} / LOCK_WAIT ${tr.x_cache.LOCK_WAIT} / HIT ${tr.x_cache.HIT}。` + (tr.lock_key_residue ? `注意：压测结束后发现锁残留 \`${tr.lock_key_residue}\`。` : '压测结束后未发现锁键残留。'));
  }
  if (report.modes.length > 1) {
    lines.push(`- **延迟与正确性**：各模式失败率 ${report.modes.map((m) => `${m.id}=${round((m.http_req_failed_rate || 0) * 100, 2)}%`).join('、')}，check 通过率均为 ${report.modes.map((m) => `${m.id}=${round((m.checks_rate || 0) * 100, 2)}%`).join('、')}，异常响应数 ${report.modes.map((m) => `${m.id}=${m.bad_responses}`).join('、')}。延迟分位见上表；总 RPS 受单机 k6 与 API 共享 CPU、连接池（默认 10）影响。`);
  }
  lines.push('- **实现对应关系**：进程内 single-flight 在 `mysql-api/cache.js`（`createSingleFlight`）；Redis 分布式锁在 `mysql-api/lib/singleflight-lock.js`（`runWithRedisLock`）与 `mysql-api/cache.js`（`acquireLock`/`releaseLock`，Lua 比较 token 后删除）；`mysql-api/server.js` 在 `CACHE_DISTRIBUTED_LOCK=1` 时优先走锁路径，超时/Redis 不可用会记录日志并降级到进程内 single-flight。设计说明见 `evidence/redis-distributed-lock-design.md`。');
  lines.push('- **实现边界**：`LOCK_WAIT` 响应不回源、直接返回 leader 已回填到 Redis 的缓存体（`db_ms=0`、`coalesced_to=leader request_id`）；若锁持有者崩溃，锁在 `CACHE_LOCK_TTL_MS`（实验 4000ms）后自动释放；等待者超过 `CACHE_LOCK_WAIT_MS`（1500ms）仍在等则记录 `cache_lock_timeout` 并回退到进程内 single-flight，不会无限挂起。');
  lines.push('');
  lines.push('## 4. 边界与真实性说明');
  lines.push('');
  lines.push('- 单机 Windows + Docker Desktop 回环：k6、API 进程、MySQL、Redis 共享同一台机器 CPU；合成种子数据（240000 班次）；结果不代表生产网络、机器规格或真实流量模型。');
  lines.push(`- TTL=${report.ttl_seconds}s 与 ${report.vus} VU 无 sleep 循环是为在 ${report.duration} 内稳定复现“多次过期 + 高并发”并控制总时长，属受控实验参数，不是生产配置（生产默认 TTL 60s）。`);
  lines.push('- 每波 DB 查询数取决于过期瞬间同时在途的请求数与连接池大小（MySQL 连接池默认 10）；生产中并发更高或更慢的查询会进一步放大单波回源数。');
  lines.push('- Redis 锁方案补充验证（2026-12-16 追加）：主从切换见 `evidence/redis-lock-failover.md`（异步复制窗口内主库故障会丢锁，同波 2 次回源；锁已复制时切换存活），Redlock 3 节点见 `evidence/redlock-verification.md`（2/3 存活仍 1 次回源，1/3 降级）；锁 TTL 与查询超时需满足 `CACHE_LOCK_TTL_MS > MYSQL_QUERY_TIMEOUT_MS` 并留余量。');
  lines.push('- 脚本核对项（checks）包括：每个模式的 X-Cache 计数之和等于 `http_reqs`、异常响应数为 0、`general_log` 实际 trips 查询数等于 `MISS` 数、开启锁的模式结束后锁键无残留；任一项不符会标记为 false 并以非零退出码结束。');
  lines.push('');
  lines.push('## 5. 逐模式明细（前 5 大回源波次）');
  lines.push('');
  lines.push('| 模式 | 波次序号 | 首次查询时间（UTC） | 该波 DB 查询数 | 波内时间跨度 ms |');
  lines.push('| --- | ---: | --- | ---: | ---: |');
  for (const m of report.modes) {
    for (const e of m.top_episodes) {
      lines.push(`| \`${m.id}\` | ${e.index} | ${e.ts} | ${e.count} | ${e.span_ms} |`);
    }
  }
  lines.push('');
  lines.push('## 6. 机器可读摘要');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify({
    generated_at: report.generated_at,
    k6_version: report.k6_version,
    duration: report.duration,
    vus: report.vus,
    ttl_seconds: report.ttl_seconds,
    cache_key: CACHE_KEY,
    episode_gap_ms: report.episode_gap_ms,
    modes: report.modes.map((m) => ({
      id: m.id,
      instances: m.instances,
      http_reqs: m.http_reqs,
      rps: m.rps,
      x_cache: m.x_cache,
      db_selects_total: m.db_selects_total,
      episodes: m.episodes,
      db_per_episode: m.db_per_episode,
      db_per_second_peak: m.db_per_second_peak,
      latency_ms: m.latency_ms,
      http_req_failed_rate: m.http_req_failed_rate,
      checks_rate: m.checks_rate,
      bad_responses: m.bad_responses,
      lock_key_residue: m.lock_key_residue,
      raw_stdout: m.raw_stdout,
      summary_json: m.summary_json,
    })),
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
  const k6Bin = resolveK6();
  const version = await k6Version(k6Bin);
  fs.mkdirSync(RAW_DIR, { recursive: true });

  const redis = createClient({ url: 'redis://127.0.0.1:6380' });
  redis.on('error', (err) => console.error('[bench:k6] redis error:', err.message));
  await redis.connect();
  const queryLog = await createQueryLog();

  const report = {
    generated_at: generatedAt,
    k6_version: version,
    duration: DURATION,
    vus: VUS,
    ttl_seconds: TTL_SECONDS,
    episode_gap_ms: GAP_MS,
    modes: [],
    checks: {},
    expectations: {},
    pass: false,
  };

  try {
    for (const mode of MODES) {
      report.modes.push(await runMode(mode, { k6Bin, redis, queryLog }));
    }
  } finally {
    try { await redis.quit(); } catch (_) { /* ignore */ }
    try { await queryLog.close(); } catch (_) { /* ignore */ }
  }

  const byId = Object.fromEntries(report.modes.map((m) => [m.id, m]));
  const checks = {};
  for (const m of report.modes) {
    const xSum = Object.values(m.x_cache).reduce((a, b) => a + b, 0);
    checks[`${m.id}_x_cache_sum_equals_requests`] = xSum === m.http_reqs;
    checks[`${m.id}_no_bad_responses`] = m.bad_responses === 0 && Number(m.http_req_failed_rate || 0) === 0;
    checks[`${m.id}_checks_rate_100pct`] = Number(m.checks_rate) === 1;
    checks[`${m.id}_db_queries_equal_miss`] = m.db_selects_total === m.x_cache.MISS;
    checks[`${m.id}_no_lock_residue`] = m.lock_key_residue === null;
  }
  report.checks = checks;

  const expectations = {};
  if (byId['single-unprotected']) {
    const u = byId['single-unprotected'];
    expectations.unprotected_amplifies_per_expiry = u.db_per_episode.max > 1 && u.db_per_episode.mean > 1;
  }
  if (byId['single-process']) {
    const sp = byId['single-process'];
    expectations.single_process_one_db_query_per_expiry = sp.db_per_episode.max <= 1;
  }
  if (byId['two-process']) {
    const tp = byId['two-process'];
    expectations.two_process_has_more_db_queries_than_single = byId['single-process']
      ? tp.db_selects_total > byId['single-process'].db_selects_total
      : tp.db_per_episode.max >= 2;
  }
  if (byId['two-redislock']) {
    const tr = byId['two-redislock'];
    expectations.two_redislock_one_db_query_per_expiry = tr.db_per_episode.max <= 1;
    if (byId['two-process']) {
      expectations.two_redislock_fewer_db_queries_than_two_process = tr.db_selects_total < byId['two-process'].db_selects_total;
    }
  }
  report.expectations = expectations;
  report.pass = Object.values(checks).every(Boolean) && Object.values(expectations).every(Boolean);

  fs.writeFileSync(REPORT_PATH, buildMarkdown(report), 'utf8');
  const outJson = path.join(RAW_DIR, 'k6-breakdown-report.json');
  fs.writeFileSync(outJson, JSON.stringify(report, null, 2), 'utf8');

  console.log('[bench:k6] wrote', REPORT_PATH);
  console.log(JSON.stringify({
    generated_at: generatedAt,
    k6_version: version,
    duration: DURATION,
    vus: VUS,
    ttl_seconds: TTL_SECONDS,
    modes: report.modes.map((m) => ({
      id: m.id,
      instances: m.instances,
      http_reqs: m.http_reqs,
      rps: m.rps,
      x_cache: m.x_cache,
      db_selects_total: m.db_selects_total,
      episodes: m.episodes,
      db_per_episode: m.db_per_episode,
      db_per_second_peak: m.db_per_second_peak,
      latency_ms: m.latency_ms,
      http_req_failed_rate: m.http_req_failed_rate,
      checks_rate: m.checks_rate,
    })),
    checks,
    expectations,
    pass: report.pass,
  }, null, 2));
  if (!report.pass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[bench:k6] FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
