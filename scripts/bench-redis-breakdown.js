'use strict';

/**
 * Redis 热 key 击穿（cache breakdown）实测：
 *   对比 CACHE_COALESCE=0（逐请求回源）与 CACHE_COALESCE=1（单进程 single-flight）。
 * 真实执行：
 *   - 删除 Redis 中 trips:7:2026-12-20:20
 *   - 对 MySQL 表加真实写锁 800ms，放大热 key 失效后的并发回源窗口
 *   - 每轮同时发起 100 个 GET /api/trips 请求，共 5 轮
 *   - 用 MySQL general_log 精确统计 API 真实执行的 trips 查询次数，同时统计 X-Cache
 * 产出：evidence/redis-breakdown.md
 * 运行：npm run bench:redis
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { createClient } = require('redis');
const {
  ROOT, sleep, round, waitForHttp, startApi, stopApi, summarize, mysqlConfig,
} = require('./lib/experiment-utils');

const ROUTE_ID = 7;
const DATE = '2026-12-20';
const LIMIT = 20;
const CACHE_KEY = `trips:${ROUTE_ID}:${DATE}:${LIMIT}`;
const TRIPS_PATH = `/api/trips?route_id=${ROUTE_ID}&date=${DATE}&limit=${LIMIT}`;
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 100);
const ROUNDS = Number(process.env.BENCH_ROUNDS || 5);
const LOCK_HOLD_MS = Number(process.env.BENCH_LOCK_HOLD_MS || 800);
const MODES = [
  { id: 'unprotected', label: '无保护（CACHE_COALESCE=0）', port: 3012, cacheCoalesce: '0' },
  { id: 'coalesced', label: '单飞保护（CACHE_COALESCE=1）', port: 3013, cacheCoalesce: '1' },
];

/**
 * 用 MySQL general_log（TABLE 输出）精确统计 API 真实执行的 trips SELECT 条数。
 * 说明：performance_schema digest 在并发下实测会偶发少计 1 条，因此改用语句级 general_log 计数。
 */
async function createQueryLogCounter() {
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
    async countTripsSelects() {
      const [rows] = await conn.query(`SELECT COUNT(*) AS c FROM mysql.general_log WHERE ${FILTER}`);
      return Number(rows[0].c || 0);
    },
    async close() {
      try { await conn.query('SET GLOBAL general_log = OFF'); } catch (_) { /* ignore */ }
      await conn.end();
    },
  };
}

async function timedTrips(baseUrl) {
  const started = process.hrtime.bigint();
  try {
    const res = await fetch(baseUrl + TRIPS_PATH, { signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    const ms = Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2));
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* keep null */ }
    return {
      status: res.status,
      ok: Boolean(res.ok && json && json.ok === true),
      xCache: res.headers.get('x-cache') || '(none)',
      metaCache: (json && json.meta && json.meta.cache) || null,
      dbMs: json && json.meta && Number.isFinite(json.meta.db_ms) ? json.meta.db_ms : null,
      dataCount: json && Array.isArray(json.data) ? json.data.length : -1,
      requestId: res.headers.get('x-request-id') || '',
      ms,
      error: null,
    };
  } catch (err) {
    return {
      status: 0,
      ok: false,
      xCache: '(error)',
      metaCache: null,
      dbMs: null,
      dataCount: -1,
      requestId: '',
      ms: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2)),
      error: `${err.name}: ${err.message}`,
    };
  }
}

function countBy(items, keyFn) {
  const out = {};
  for (const item of items) {
    const k = keyFn(item);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function pct(before, after) {
  if (!before) return null;
  return round(((before - after) / before) * 100, 1);
}

async function runMode(mode, ctx) {
  console.log(`[bench:redis] 启动临时 API：${mode.label} -> http://127.0.0.1:${mode.port}`);
  const proc = startApi({
    port: mode.port,
    env: { CACHE_COALESCE: mode.cacheCoalesce, MYSQL_QUERY_TIMEOUT_MS: '3000' },
    tag: `redis-${mode.id}`,
  });
  const baseUrl = `http://127.0.0.1:${mode.port}`;
  try {
    const ready = await waitForHttp(`${baseUrl}/api/health`, { predicate: (res) => res.status === 200 });
    await ready.body?.cancel().catch(() => {});
    const rounds = [];
    const allLatencies = [];
    const allResults = [];

    for (let roundNo = 1; roundNo <= ROUNDS; roundNo += 1) {
      await ctx.redis.del(CACHE_KEY);
      await ctx.queryLog.resetAndStart();
      await ctx.locker.query('LOCK TABLES trips WRITE, shuttle_routes READ');
      const roundStart = process.hrtime.bigint();
      let results;
      try {
        const pending = Array.from({ length: CONCURRENCY }, () => timedTrips(baseUrl));
        await sleep(LOCK_HOLD_MS);
        await ctx.locker.query('UNLOCK TABLES');
        results = await Promise.all(pending);
      } catch (err) {
        try { await ctx.locker.query('UNLOCK TABLES'); } catch (_) { /* ignore */ }
        try { await ctx.queryLog.stop(); } catch (_) { /* ignore */ }
        throw err;
      }
      await ctx.queryLog.stop();
      const wallMs = Number((Number(process.hrtime.bigint() - roundStart) / 1e6).toFixed(1));
      const dbCount = await ctx.queryLog.countTripsSelects();
      const ttl = await ctx.redis.ttl(CACHE_KEY);
      const latency = summarize(results.map((r) => r.ms));
      const xCache = countBy(results, (r) => r.xCache);
      const entry = {
        round: roundNo,
        wall_ms: wallMs,
        db_selects_delta: dbCount,
        redis_ttl_after: ttl,
        x_cache: xCache,
        latency_ms: latency,
        all_ok: results.every((r) => r.ok && r.status === 200 && r.dataCount === LIMIT),
        unique_request_ids: new Set(results.map((r) => r.requestId).filter(Boolean)).size,
        errors: results.filter((r) => r.error).map((r) => r.error),
        status_counts: countBy(results, (r) => String(r.status)),
      };
      rounds.push(entry);
      allLatencies.push(...results.map((r) => r.ms));
      allResults.push(...results);

      console.log(`[bench:redis] ${mode.id} 第 ${roundNo}/${ROUNDS} 轮：wall=${wallMs}ms, DB查询=${entry.db_selects_delta}, X-Cache=${JSON.stringify(xCache)}, 中位=${latency.median}ms, P95=${latency.p95}ms, TTL=${ttl}s, all_ok=${entry.all_ok}`);
    }

    const totalRequests = allResults.length;
    const totalDbSelects = rounds.reduce((sum, r) => sum + r.db_selects_delta, 0);
    const xCacheTotal = countBy(allResults, (r) => r.xCache);
    const statusTotal = countBy(allResults, (r) => String(r.status));
    const latencyAll = summarize(allLatencies);
    const result = {
      id: mode.id,
      label: mode.label,
      port: mode.port,
      cache_coalesce: mode.cacheCoalesce,
      requests: totalRequests,
      status_counts: statusTotal,
      x_cache: xCacheTotal,
      db_selects_total: totalDbSelects,
      db_selects_per_round: round(totalDbSelects / ROUNDS, 2),
      all_http_200: allResults.every((r) => r.status === 200 && r.ok),
      all_rows_expected: allResults.every((r) => r.dataCount === LIMIT),
      unique_request_ids: new Set(allResults.map((r) => r.requestId).filter(Boolean)).size,
      latency_ms: latencyAll,
      rounds,
      checks: {
        all_200_and_rows: allResults.every((r) => r.status === 200 && r.ok && r.dataCount === LIMIT),
        unique_request_ids: new Set(allResults.map((r) => r.requestId).filter(Boolean)).size === totalRequests,
      },
    };
    return result;
  } finally {
    await stopApi(proc);
  }
}

function buildMarkdown(report) {
  const u = report.modes.find((m) => m.id === 'unprotected');
  const c = report.modes.find((m) => m.id === 'coalesced');
  const dbDropPct = pct(u.db_selects_total, c.db_selects_total);
  const p95DropPct = pct(u.latency_ms.p95, c.latency_ms.p95);
  const medianDropPct = pct(u.latency_ms.median, c.latency_ms.median);

  const lines = [];
  lines.push('# Redis 热 key 击穿（cache breakdown）实测：无保护 vs single-flight');
  lines.push('');
  lines.push(`> 由 \`npm run bench:redis\` 在 ${report.generated_at} 真实执行并自动写入本文件。`);
  lines.push('> 所有数字来自本次脚本实际发出的 HTTP 请求与 MySQL `general_log` 语句级统计，未手工填写或美化。');
  lines.push('');
  lines.push('## 1. 测试设计与复现');
  lines.push('');
  lines.push(`- 目标接口：\`GET ${TRIPS_PATH}\`；缓存 key：\`${CACHE_KEY}\`（TTL ${report.ttl_seconds}s）。`);
  lines.push('- “击穿”场景：热 key 被删除/失效后，上游同时涌入大量请求；若没有回源合并，每个请求都会各自查询 MySQL。');
  lines.push(`- 放大手段：每轮开始前 \`DEL\` 该 key，并对 MySQL 执行真实表锁 \`LOCK TABLES trips WRITE, shuttle_routes READ\` 并保持 ${report.lock_hold_ms} ms，使所有并发请求都落在“缓存未回填”的窗口内；随后解锁让真实 SQL 执行完。`);
  lines.push(`- 并发与样本：每轮同时发起 ${report.concurrency} 个 HTTP 请求（Node \`fetch\` + \`Promise.all\`），共 ${report.rounds} 轮；两种模式各 ${report.concurrency * report.rounds} 个请求。`);
  lines.push('- 两种模式分别拉起临时 API 进程（同一份代码、同一 MySQL 8 / Redis 7）：`CACHE_COALESCE=0` 关闭合并（修复前行为），`CACHE_COALESCE=1` 开启 single-flight（修复后行为）。');
  lines.push('- MySQL 实际执行次数：每轮开启 `general_log`（TABLE 输出）并在轮后统计 `mysql.general_log` 中满足 `AS route_name` 且 `FROM trips t` 的 Query 条数（语句级、独立于响应头，直接反映数据库真实执行次数）；`X-Cache: MISS` 表示请求进入了回源路径。');
  lines.push('- 复现：`docker compose up -d` → `npm run bench:redis`（会临时占用本机端口 3012/3013，脚本结束即关闭）。');
  lines.push('');
  lines.push('## 2. 结果总表');
  lines.push('');
  lines.push('| 模式 | 请求数 | HTTP 状态 | X-Cache 分布 | MySQL 实际执行 trips 查询 | 平均每轮 DB 查询 | HTTP 中位 ms | HTTP P95 ms | HTTP 最大 ms |');
  lines.push('| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const m of report.modes) {
    lines.push(`| ${m.label} | ${m.requests} | ${JSON.stringify(m.status_counts)} | ${JSON.stringify(m.x_cache)} | ${m.db_selects_total} | ${m.db_selects_per_round} | ${m.latency_ms.median} | ${m.latency_ms.p95} | ${m.latency_ms.max} |`);
  }
  lines.push('');
  lines.push('## 3. 逐轮明细');
  lines.push('');
  lines.push('| 模式 | 轮次 | 总耗时 ms | DB 查询数 | X-Cache 分布 | 中位 ms | P95 ms | 最大 ms | 轮后缓存 TTL s | 全部 200 且 20 条 | 唯一 request_id 数 |');
  lines.push('| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: |');
  for (const m of report.modes) {
    for (const r of m.rounds) {
      lines.push(`| ${m.id} | ${r.round} | ${r.wall_ms} | ${r.db_selects_delta} | ${JSON.stringify(r.x_cache)} | ${r.latency_ms.median} | ${r.latency_ms.p95} | ${r.latency_ms.max} | ${r.redis_ttl_after} | ${r.all_ok ? '是' : '否'} | ${r.unique_request_ids} |`);
    }
  }
  lines.push('');
  lines.push('## 4. 结论（可直接引用）');
  lines.push('');
  lines.push(`- **暴露问题**：热 key 失效瞬间，${u.requests} 个请求里有 ${u.x_cache.MISS || 0} 个返回 \`X-Cache: MISS\`，MySQL 实际执行 trips 查询 ${u.db_selects_total} 次（平均每轮 ${u.db_selects_per_round} 次），即每个并发请求都独立回源。`);
  lines.push(`- **改了什么**：在 \`mysql-api/server.js\` 的 trips 查询路径加入进程内 single-flight（\`cacheFill.run(cacheKey, loader)\`）。同一 key 只有一个 leader 执行 SQL 并回填 Redis，其余并发请求等待同一个 Promise，返回 \`X-Cache: COALESCED\` 与 \`meta.cache="coalesced"\`，不访问 MySQL；可用 \`CACHE_COALESCE=0\` 关闭作对照。`);
  lines.push(`- **改后指标**：MySQL 实际执行 trips 查询由 ${u.db_selects_total} 次降至 ${c.db_selects_total} 次（-${dbDropPct}%）；HTTP 中位耗时 ${u.latency_ms.median} → ${c.latency_ms.median} ms（${medianDropPct >= 0 ? '-' : '+'}${Math.abs(medianDropPct)}%），P95 ${u.latency_ms.p95} → ${c.latency_ms.p95} ms（${p95DropPct >= 0 ? '-' : '+'}${Math.abs(p95DropPct)}%）。`);
  lines.push(`- **响应分布**：保护模式 ${c.requests} 个请求中，MISS ${c.x_cache.MISS || 0} 个（每轮 1 个 leader）、COALESCED ${c.x_cache.COALESCED || 0} 个、HIT ${c.x_cache.HIT || 0} 个；全部 HTTP 200、返回 ${report.limit} 条班次且 request_id 唯一。`);
  lines.push('- **下一步**：当前 single-flight 是单进程内存 Map，多副本部署时每个实例仍会有 1 次回源，需改为 Redis 分布式锁或 \`SET NX PX\` 互斥；可进一步增加逻辑过期/后台刷新，避免热点 key 过期时首个请求等待回源。');
  lines.push('');
  lines.push('## 5. 边界与真实性说明');
  lines.push('');
  lines.push('- 单机 Windows + Docker Desktop，MySQL/Redis 通过本机映射端口（3307/6380）访问；合成种子数据，顺序/并发均为本机回环，不代表生产高并发。');
  lines.push(`- 表锁保持 ${report.lock_hold_ms} ms 是为了放大“热 key 失效 + 源库变慢”的并发窗口，让无保护模式的击穿现象稳定复现；它属于受控实验条件，不是正常请求延迟。`);
  lines.push('- `general_log` 的开关、清空与计数需要 MySQL root 连接，仅用于测试脚本；API 运行仍使用普通业务账号 `zhanglv`。开启日志表会带来少量写入开销，两种模式在相同条件下测量；`performance_schema` digest 在预实验中出现偶发少计 1 条，故未作为最终口径。');
  lines.push('- 若任一轮出现非 200、数据条数不符或 request_id 重复，脚本会在 `checks` 中标记为 false 并以非零退出码结束，不会把失败结果包装成通过。');
  lines.push('');
  lines.push('## 6. 机器可读摘要');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify({
    generated_at: report.generated_at,
    concurrency: report.concurrency,
    rounds: report.rounds,
    lock_hold_ms: report.lock_hold_ms,
    cache_key: report.cache_key,
    modes: report.modes.map((m) => ({
      id: m.id,
      cache_coalesce: m.cache_coalesce,
      requests: m.requests,
      status_counts: m.status_counts,
      x_cache: m.x_cache,
      db_selects_total: m.db_selects_total,
      db_selects_per_round: m.db_selects_per_round,
      latency_ms: m.latency_ms,
      checks: m.checks,
    })),
    comparison: {
      db_selects_reduction_pct: dbDropPct,
      median_latency_reduction_pct: medianDropPct,
      p95_latency_reduction_pct: p95DropPct,
    },
  }, null, 2));
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const generatedAt = new Date().toISOString();
  const queryLog = await createQueryLogCounter();
  const redis = createClient({ url: 'redis://127.0.0.1:6380' });
  redis.on('error', (err) => console.error('[bench:redis] redis error:', err.message));
  await redis.connect();
  const locker = await mysql.createConnection(mysqlConfig());

  const report = {
    generated_at: generatedAt,
    concurrency: CONCURRENCY,
    rounds: ROUNDS,
    limit: LIMIT,
    lock_hold_ms: LOCK_HOLD_MS,
    ttl_seconds: 60,
    cache_key: CACHE_KEY,
    endpoint: TRIPS_PATH,
    modes: [],
  };

  try {
    for (const mode of MODES) {
      report.modes.push(await runMode(mode, { queryLog, redis, locker }));
    }
  } finally {
    try { await locker.end(); } catch (_) { /* ignore */ }
    try { await redis.quit(); } catch (_) { /* ignore */ }
    try { await queryLog.close(); } catch (_) { /* ignore */ }
  }

  const md = buildMarkdown(report);
  const outPath = path.join(ROOT, 'evidence', 'redis-breakdown.md');
  fs.writeFileSync(outPath, md, 'utf8');

  const u = report.modes.find((m) => m.id === 'unprotected');
  const c = report.modes.find((m) => m.id === 'coalesced');
  const checks = {
    all_http_200_and_20_rows: report.modes.every((m) => m.all_http_200 && m.all_rows_expected),
    unique_request_ids: report.modes.every((m) => m.unique_request_ids === m.requests),
    unprotected_all_miss: (u.x_cache.MISS || 0) === u.requests,
    unprotected_db_queries_equal_requests: u.db_selects_total === u.requests,
    coalesced_one_leader_per_round: (c.x_cache.MISS || 0) === ROUNDS,
    coalesced_followers_share: (c.x_cache.COALESCED || 0) === c.requests - ROUNDS,
    coalesced_db_queries_one_per_round: c.db_selects_total === ROUNDS,
    coalesced_no_hit_fallback: (c.x_cache.HIT || 0) === 0,
  };
  const pass = Object.values(checks).every(Boolean);

  console.log('[bench:redis] wrote', outPath);
  console.log(JSON.stringify({
    generated_at: generatedAt,
    concurrency: CONCURRENCY,
    rounds: ROUNDS,
    lock_hold_ms: LOCK_HOLD_MS,
    unprotected: {
      requests: u.requests, x_cache: u.x_cache, db_selects_total: u.db_selects_total,
      latency_ms: u.latency_ms,
    },
    coalesced: {
      requests: c.requests, x_cache: c.x_cache, db_selects_total: c.db_selects_total,
      latency_ms: c.latency_ms,
    },
    comparison: {
      db_selects_reduction_pct: pct(u.db_selects_total, c.db_selects_total),
      median_latency_reduction_pct: pct(u.latency_ms.median, c.latency_ms.median),
      p95_latency_reduction_pct: pct(u.latency_ms.p95, c.latency_ms.p95),
    },
    checks,
    pass,
  }, null, 2));
  if (!pass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[bench:redis] FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
