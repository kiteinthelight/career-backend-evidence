'use strict';

/**
 * MySQL 慢查询/锁等待超时（504）故障复现与修复验证：
 *   1) 修复前对照：MYSQL_QUERY_TIMEOUT_MS=0（无查询超时），客户端 2.5s 内拿不到响应
 *   2) 修复后：MYSQL_QUERY_TIMEOUT_MS=800，真实 LOCK TABLES 阻塞下约 0.8s 返回 504 MYSQL_TIMEOUT
 *   3) 对照：MySQL 端口不可达快速返回 503 MYSQL_UNAVAILABLE（不与 504 混淆）
 * 产出：evidence/mysql-timeout-504.md
 * 运行：npm run incident:mysql
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const {
  ROOT, sleep, round, waitForHttp, startApi, stopApi, readJsonl, mysqlConfig,
} = require('./lib/experiment-utils');

const TRIPS_PATH = '/api/trips?route_id=7&date=2026-12-20&limit=20&nocache=1';
const QUERY_TIMEOUT_MS = Number(process.env.INCIDENT_QUERY_TIMEOUT_MS || 800);
const CLIENT_ABORT_MS = Number(process.env.INCIDENT_CLIENT_ABORT_MS || 2500);
const UNREACHABLE_PORT = 59997;

async function acquireLock(locker) {
  await locker.query('LOCK TABLES trips WRITE, shuttle_routes READ');
}

async function releaseLock(locker) {
  try { await locker.query('UNLOCK TABLES'); } catch (_) { /* ignore */ }
}

function findLogs(logFile, requestId, pathIncludes) {
  const rows = readJsonl(logFile);
  return rows.filter((r) => {
    if (requestId && r.request_id !== requestId) return false;
    if (pathIncludes && r.path && !String(r.path).includes(pathIncludes)) return false;
    return ['request_failed', 'request', 'server_started'].includes(r.event);
  });
}

async function runBaseline(locker) {
  const proc = startApi({
    port: 3014,
    env: { MYSQL_QUERY_TIMEOUT_MS: '0', CACHE_COALESCE: '1' },
    tag: 'mysql-504-baseline',
  });
  const base = 'http://127.0.0.1:3014';
  try {
    const ready = await waitForHttp(`${base}/api/health`, { predicate: (r) => r.status === 200 });
    await ready.body?.cancel().catch(() => {});
    let result;
    await acquireLock(locker);
    const started = process.hrtime.bigint();
    try {
      const res = await fetch(base + TRIPS_PATH, { signal: AbortSignal.timeout(CLIENT_ABORT_MS) });
      const text = await res.text();
      result = {
        got_response: true,
        http_status: res.status,
        elapsed_ms: round(Number(process.hrtime.bigint() - started) / 1e6, 1),
        body: text,
      };
    } catch (err) {
      result = {
        got_response: false,
        http_status: null,
        elapsed_ms: round(Number(process.hrtime.bigint() - started) / 1e6, 1),
        error_name: err.name,
        error_message: err.message,
        pending_over_ms: CLIENT_ABORT_MS,
      };
    } finally {
      await releaseLock(locker);
    }
    // 解锁后服务端挂起的那条 SQL 会继续执行完；留时间让日志落盘并验证服务恢复
    await sleep(500);
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) });
    const healthJson = await health.json();
    const logs = readJsonl(proc.logFile).filter((r) => r.event === 'request' && r.path === '/api/trips');
    return {
      ...result,
      unlocked_after_ms: CLIENT_ABORT_MS,
      health_after_unlock_status: health.status,
      health_after_unlock_db: healthJson.db && healthJson.db.status,
      server_request_logs: logs.slice(-2),
      log_file: path.relative(ROOT, proc.logFile),
    };
  } finally {
    await stopApi(proc);
  }
}

async function runFixed(locker) {
  const proc = startApi({
    port: 3015,
    env: { MYSQL_QUERY_TIMEOUT_MS: String(QUERY_TIMEOUT_MS), CACHE_COALESCE: '1' },
    tag: 'mysql-504-fixed',
  });
  const base = 'http://127.0.0.1:3015';
  try {
    const ready = await waitForHttp(`${base}/api/health`, { predicate: (r) => r.status === 200 });
    await ready.body?.cancel().catch(() => {});
    let result;
    await acquireLock(locker);
    const started = process.hrtime.bigint();
    try {
      const res = await fetch(base + TRIPS_PATH, { signal: AbortSignal.timeout(6000) });
      const elapsed = round(Number(process.hrtime.bigint() - started) / 1e6, 1);
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) { /* keep null */ }
      result = {
        got_response: true,
        http_status: res.status,
        elapsed_ms: elapsed,
        request_id: res.headers.get('x-request-id') || (json && json.request_id) || null,
        content_type: res.headers.get('content-type'),
        body: json || text,
      };
    } catch (err) {
      result = {
        got_response: false,
        http_status: null,
        elapsed_ms: round(Number(process.hrtime.bigint() - started) / 1e6, 1),
        error_name: err.name,
        error_message: err.message,
      };
    } finally {
      await releaseLock(locker);
    }
    // 等待服务端被超时客户端的 SQL 在解锁后收尾，再验证服务与连接池可继续服务
    await sleep(600);
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) });
    const healthJson = await health.json();
    const recoveryStarted = process.hrtime.bigint();
    const recovery = await fetch(base + TRIPS_PATH, { signal: AbortSignal.timeout(4000) });
    const recoveryText = await recovery.text();
    const recoveryMs = round(Number(process.hrtime.bigint() - recoveryStarted) / 1e6, 1);
    let recoveryJson = null;
    try { recoveryJson = JSON.parse(recoveryText); } catch (_) { /* keep null */ }
    await sleep(250);
    const logRows = readJsonl(proc.logFile);
    const rid = result.request_id;
    const relatedLogs = logRows.filter((r) => r.request_id === rid && ['request_failed', 'request'].includes(r.event));
    return {
      ...result,
      health_after_unlock_status: health.status,
      health_after_unlock_db: healthJson.db && healthJson.db.status,
      recovery_trips_status: recovery.status,
      recovery_trips_ms: recoveryMs,
      recovery_rows: recoveryJson && Array.isArray(recoveryJson.data) ? recoveryJson.data.length : -1,
      log_events: relatedLogs,
      log_file: path.relative(ROOT, proc.logFile),
    };
  } finally {
    await stopApi(proc);
  }
}

async function runUnavailable() {
  const proc = startApi({
    port: 3016,
    env: {
      MYSQL_PORT: String(UNREACHABLE_PORT),
      MYSQL_QUERY_TIMEOUT_MS: String(QUERY_TIMEOUT_MS),
      MYSQL_CONNECT_TIMEOUT_MS: '1000',
      CACHE_COALESCE: '1',
    },
    tag: 'mysql-503-unavailable',
  });
  const base = 'http://127.0.0.1:3016';
  try {
    // 端口不可达时 /api/health 会返回 503 JSON，能收到任意 HTTP 响应即说明 API 进程已启动
    const ready = await waitForHttp(`${base}/api/health`, { predicate: () => true });
    const healthStatus = ready.status;
    let healthJson = null;
    try { healthJson = await ready.json(); } catch (_) { /* keep null */ }
    const started = process.hrtime.bigint();
    const res = await fetch(base + TRIPS_PATH, { signal: AbortSignal.timeout(5000) });
    const elapsed = round(Number(process.hrtime.bigint() - started) / 1e6, 1);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* keep null */ }
    const requestId = res.headers.get('x-request-id') || (json && json.request_id) || null;
    await sleep(250);
    const logRows = readJsonl(proc.logFile);
    return {
      health_status: healthStatus,
      health_db_status: healthJson && healthJson.db && healthJson.db.status,
      http_status: res.status,
      elapsed_ms: elapsed,
      request_id: requestId,
      body: json || text,
      log_events: logRows.filter((r) => r.request_id === requestId && ['request_failed', 'request'].includes(r.event)),
      log_file: path.relative(ROOT, proc.logFile),
    };
  } finally {
    await stopApi(proc);
  }
}

function jsonBlock(obj) {
  return ['```json', JSON.stringify(obj, null, 2), '```'];
}

function buildMarkdown(report) {
  const b = report.baseline;
  const f = report.fixed;
  const u = report.unavailable;
  const lines = [];
  lines.push('# MySQL 慢查询 / 锁等待无超时保护（504 修复与复测）');
  lines.push('');
  lines.push(`> 由 \`npm run incident:mysql\` 在 ${report.generated_at} 真实执行并自动写入本文件。`);
  lines.push(`> 修复验证使用 \`MYSQL_QUERY_TIMEOUT_MS=${report.query_timeout_ms}\`（生产默认 3000ms，测试用小阈值缩短等待）；全部数字来自本次真实输出。`);
  lines.push('');
  lines.push('## 1. 现象与根因');
  lines.push('');
  lines.push('- 原实现 `pool.query(sql, params)` 没有查询超时。当 MySQL 出现表锁等待/慢查询时，HTTP 请求会一直挂起，占用 Express 连接与连接池中的 MySQL 连接。');
  lines.push(`- 复现方式：用一个真实 MySQL 连接执行 \`LOCK TABLES trips WRITE, shuttle_routes READ\` 阻塞 \`/api/trips\` 的 SELECT；修复前模式（\`MYSQL_QUERY_TIMEOUT_MS=0\`）下，客户端等待 ${CLIENT_ABORT_MS}ms 仍未拿到 HTTP 响应。`);
  lines.push('- 修复：在 `mysql-api/db.js` 统一为每条 SQL 附加 mysql2 `timeout`（`runQuery`），事务内查询同样生效；`mysql-api/lib/errors.js` 将 `PROTOCOL_SEQUENCE_TIMEOUT` / `ETIMEDOUT` 映射为 **504 `MYSQL_TIMEOUT`**，连接拒绝等不可用错误映射为 **503 `MYSQL_UNAVAILABLE`**，并由 `sendError` 记录同 `request_id` 的错误日志。');
  lines.push(`- 配置：\`MYSQL_QUERY_TIMEOUT_MS\`（默认 3000，0 仅用于关闭超时的对照实验）；本次修复验证设为 ${QUERY_TIMEOUT_MS}ms。`);
  lines.push('');
  lines.push('## 2. 修复前 / 修复后 / 对照结果');
  lines.push('');
  lines.push('| 场景 | 配置 | 客户端等待 | HTTP 状态 | 错误码 | 结构化返回 | 解锁后服务恢复 |');
  lines.push('| --- | --- | ---: | --- | --- | --- | --- |');
  lines.push(`| 修复前（真实表锁阻塞） | \`MYSQL_QUERY_TIMEOUT_MS=0\` | ${b.elapsed_ms}ms 客户端主动中止（${b.error_name || 'TimeoutError'}），未收到响应 | 无 | 无 | 否（挂起） | \`/api/health\` ${b.health_after_unlock_status}，db=${b.health_after_unlock_db}；该客户端已断开的请求未产生 request 完成日志（日志数组为空） |`);
  lines.push(`| 修复后（真实表锁阻塞） | \`MYSQL_QUERY_TIMEOUT_MS=${QUERY_TIMEOUT_MS}\` | ${f.elapsed_ms}ms | **${f.http_status}** | **${f.body && f.body.error && f.body.error.code}** | 是 | \`/api/health\` ${f.health_after_unlock_status}，db=${f.health_after_unlock_db}；正常 trips 请求 ${f.recovery_trips_status} / ${f.recovery_trips_ms}ms / ${f.recovery_rows} 条 |`);
  lines.push(`| 对照：MySQL 端口 ${UNREACHABLE_PORT} 不可达 | \`MYSQL_QUERY_TIMEOUT_MS=${QUERY_TIMEOUT_MS}\` | ${u.elapsed_ms}ms | **${u.http_status}** | **${u.body && u.body.error && u.body.error.code}** | 是 | 健康检查 HTTP ${u.health_status}，db=${u.health_db_status} |`);
  lines.push('');
  lines.push('## 3. 真实响应摘要（原文）');
  lines.push('');
  lines.push('### 3.1 修复前：客户端 2.5s 超时中止，未收到 HTTP 响应');
  lines.push('');
  lines.push(`- 客户端耗时：${b.elapsed_ms}ms；结果：\`${b.error_name}: ${b.error_message}\`；未拿到 HTTP 状态码。`);
  lines.push('- 解锁后服务端日志（`finish` 事件未触发，该客户端已断开的请求没有完成记录，数组为空）：');
  lines.push('');
  lines.push(...jsonBlock(b.server_request_logs));
  lines.push('');
  lines.push('### 3.2 修复后：约 0.8s 返回 504 + 结构化错误（表锁仍被持有）');
  lines.push('');
  lines.push(...jsonBlock({ http_status: f.http_status, elapsed_ms: f.elapsed_ms, request_id: f.request_id, body: f.body }));
  lines.push('');
  lines.push('- 同一 `request_id` 的应用日志（错误日志 + 访问日志）：');
  lines.push('');
  lines.push(...jsonBlock(f.log_events));
  lines.push('');
  lines.push('### 3.3 对照：MySQL 端口不可达返回 503（不是 504）');
  lines.push('');
  lines.push(...jsonBlock({ http_status: u.http_status, elapsed_ms: u.elapsed_ms, request_id: u.request_id, body: u.body }));
  lines.push('');
  lines.push(...jsonBlock(u.log_events));
  lines.push('');
  lines.push('## 4. 结论（可直接引用）');
  lines.push('');
  lines.push(`- **暴露问题**：MySQL 查询缺少超时保护；真实表锁阻塞下，客户端等待 ${CLIENT_ABORT_MS}ms 超时中止仍未收到响应（修复前对照），且该客户端已断开的请求没有产生完成日志。`);
  lines.push(`- **改动**：为所有业务 SQL 增加 \`timeout\` 参数（默认 ${report.default_query_timeout_ms}ms，本次实测 ${QUERY_TIMEOUT_MS}ms），并将驱动超时映射为 504 \`MYSQL_TIMEOUT\`、连接不可用映射为 503 \`MYSQL_UNAVAILABLE\`，错误响应带 \`request_id\` 且写入 \`app.log\`。`);
  lines.push(`- **结果**：同样表锁阻塞下，${f.elapsed_ms}ms 返回 HTTP ${f.http_status} / \`${f.body && f.body.error && f.body.error.code}\`；解锁后 \`/api/health\` ${f.health_after_unlock_status}，随即正常 trips 请求 ${f.recovery_trips_status}（${f.recovery_trips_ms}ms、${f.recovery_rows} 条）；端口不可达时 ${u.elapsed_ms}ms 返回 503 \`${u.body && u.body.error && u.body.error.code}\`。`);
  lines.push('- **下一步**：mysql2 的 query timeout 是客户端不再等待，并不会自动取消 MySQL 服务端仍在执行的语句；生产可结合 `MAX_EXECUTION_TIME`、`KILL QUERY`、缩短事务与锁等待、连接池隔离，避免超时后服务端慢查询继续占用资源。');
  lines.push('');
  lines.push('## 5. 边界与真实性说明');
  lines.push('');
  lines.push(`- 表锁由测试脚本通过真实 MySQL \`LOCK TABLES\` 持有，客户端使用 Node \`fetch\`；修复前后分别拉起独立临时 API 进程（端口 3014/3015/3016），连接同一套 MySQL 8 / Redis 7，不修改运行中容器。`);
  lines.push('- 测试阈值 800ms 小于生产默认 3000ms，仅用于缩短实验等待；默认值与容器环境变量见 `.env.example` 与 `docker-compose.yml`。');
  lines.push('- 单机 Docker Desktop 回环、合成种子数据、单请求锁等待；不代表生产高并发或真实慢查询分布。');
  lines.push('- 若修复后未返回 504、耗时异常或解锁后服务未恢复，脚本以非零退出码结束，不隐藏失败。');
  lines.push('');
  lines.push('## 6. 复现');
  lines.push('');
  lines.push('```bash');
  lines.push('docker compose up -d          # 确保 MySQL/Redis/API 运行');
  lines.push('npm run incident:mysql        # 重新执行三组实验并重写本文件');
  lines.push('```');
  lines.push('');
  lines.push('## 7. 机器可读摘要');
  lines.push('');
  lines.push(...jsonBlock({
    generated_at: report.generated_at,
    query_timeout_ms: report.query_timeout_ms,
    default_query_timeout_ms: report.default_query_timeout_ms,
    client_abort_ms: CLIENT_ABORT_MS,
    baseline: {
      got_response: b.got_response,
      http_status: b.http_status,
      elapsed_ms: b.elapsed_ms,
      error_name: b.error_name || null,
      health_after_unlock_status: b.health_after_unlock_status,
      server_log_statuses: b.server_request_logs.map((l) => l.status),
    },
    fixed: {
      got_response: f.got_response,
      http_status: f.http_status,
      elapsed_ms: f.elapsed_ms,
      request_id: f.request_id,
      error_code: f.body && f.body.error && f.body.error.code,
      message: f.body && f.body.error && f.body.error.message,
      log_statuses: f.log_events.map((e) => ({ event: e.event, status: e.status, code: e.code || null, duration_ms: e.duration_ms ?? null })),
      health_after_unlock_status: f.health_after_unlock_status,
      recovery_trips_status: f.recovery_trips_status,
      recovery_trips_ms: f.recovery_trips_ms,
      recovery_rows: f.recovery_rows,
    },
    unavailable: {
      http_status: u.http_status,
      elapsed_ms: u.elapsed_ms,
      request_id: u.request_id,
      error_code: u.body && u.body.error && u.body.error.code,
      health_status: u.health_status,
      health_db_status: u.health_db_status,
    },
    checks: report.checks,
    pass: Object.values(report.checks).every(Boolean),
  }));
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const generatedAt = new Date().toISOString();
  const locker = await mysql.createConnection(mysqlConfig());
  let baseline;
  let fixed;
  let unavailable;
  try {
    console.log('[incident:mysql] 1/3 修复前对照（无查询超时）...');
    baseline = await runBaseline(locker);
    console.log(`[incident:mysql] 修复前：got_response=${baseline.got_response}, elapsed=${baseline.elapsed_ms}ms, error=${baseline.error_name}, health_after_unlock=${baseline.health_after_unlock_status}`);

    console.log(`[incident:mysql] 2/3 修复后（MYSQL_QUERY_TIMEOUT_MS=${QUERY_TIMEOUT_MS}）...`);
    fixed = await runFixed(locker);
    console.log(`[incident:mysql] 修复后：status=${fixed.http_status}, elapsed=${fixed.elapsed_ms}ms, code=${fixed.body && fixed.body.error && fixed.body.error.code}, request_id=${fixed.request_id}, recovery=${fixed.recovery_trips_status}`);

    console.log('[incident:mysql] 3/3 对照：MySQL 端口不可达...');
    unavailable = await runUnavailable();
    console.log(`[incident:mysql] 不可达：status=${unavailable.http_status}, elapsed=${unavailable.elapsed_ms}ms, code=${unavailable.body && unavailable.body.error && unavailable.body.error.code}`);
  } finally {
    await releaseLock(locker);
    try { await locker.end(); } catch (_) { /* ignore */ }
  }

  const checks = {
    baseline_client_timed_out_without_response: baseline.got_response === false && baseline.error_name === 'TimeoutError',
    baseline_recovers_after_unlock: baseline.health_after_unlock_status === 200 && baseline.health_after_unlock_db === 'ok',
    fixed_returns_504: fixed.http_status === 504,
    fixed_error_code_mysql_timeout: Boolean(fixed.body && fixed.body.error && fixed.body.error.code === 'MYSQL_TIMEOUT'),
    fixed_within_timeout_window: fixed.elapsed_ms >= QUERY_TIMEOUT_MS * 0.8 && fixed.elapsed_ms < 3000,
    fixed_error_details_timeout_ms: Boolean(fixed.body && fixed.body.error && fixed.body.error.details && fixed.body.error.details.timeout_ms === QUERY_TIMEOUT_MS),
    fixed_logs_same_request_id_and_504: fixed.log_events.some((e) => e.event === 'request_failed' && e.code === 'MYSQL_TIMEOUT' && e.status === 504)
      && fixed.log_events.some((e) => e.event === 'request' && e.status === 504),
    fixed_service_recovers: fixed.health_after_unlock_status === 200 && fixed.recovery_trips_status === 200 && fixed.recovery_rows === 20,
    unavailable_returns_503_mysql_unavailable: unavailable.http_status === 503
      && Boolean(unavailable.body && unavailable.body.error && unavailable.body.error.code === 'MYSQL_UNAVAILABLE'),
  };

  const report = {
    generated_at: generatedAt,
    query_timeout_ms: QUERY_TIMEOUT_MS,
    default_query_timeout_ms: 3000,
    baseline,
    fixed,
    unavailable,
    checks,
  };

  const outPath = path.join(ROOT, 'evidence', 'mysql-timeout-504.md');
  fs.writeFileSync(outPath, buildMarkdown(report), 'utf8');
  const pass = Object.values(checks).every(Boolean);

  console.log('[incident:mysql] wrote', outPath);
  console.log(JSON.stringify({
    generated_at: generatedAt,
    query_timeout_ms: QUERY_TIMEOUT_MS,
    baseline: {
      got_response: baseline.got_response,
      http_status: baseline.http_status,
      elapsed_ms: baseline.elapsed_ms,
      client_error: baseline.error_name,
      server_log_statuses: baseline.server_request_logs.map((l) => l.status),
      health_after_unlock_status: baseline.health_after_unlock_status,
    },
    fixed: {
      http_status: fixed.http_status,
      elapsed_ms: fixed.elapsed_ms,
      request_id: fixed.request_id,
      error: fixed.body && fixed.body.error,
      log_event_count: fixed.log_events.length,
      recovery_trips_status: fixed.recovery_trips_status,
      recovery_trips_ms: fixed.recovery_trips_ms,
      recovery_rows: fixed.recovery_rows,
    },
    unavailable: {
      http_status: unavailable.http_status,
      elapsed_ms: unavailable.elapsed_ms,
      error_code: unavailable.body && unavailable.body.error && unavailable.body.error.code,
    },
    checks,
    pass,
  }, null, 2));
  if (!pass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[incident:mysql] FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
