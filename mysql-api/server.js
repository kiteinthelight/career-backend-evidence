'use strict';

const crypto = require('crypto');
const express = require('express');
const { loadConfig } = require('./config');
const { createPool, withTransaction, runQuery } = require('./db');
const { createCache, createSingleFlight } = require('./cache');
const { createLogger } = require('./lib/logger');
const { OllamaError, checkOllama, generateWithOllama } = require('./lib/ollama');
const { normalizeMysqlError } = require('./lib/errors');
const { runWithRedisLock } = require('./lib/singleflight-lock');
const { createRedlockLockClient } = require('./lib/redlock');

const cfg = loadConfig();
const logger = createLogger(cfg.logDir);
const pool = createPool(cfg.mysql);
const cacheFill = createSingleFlight();
let cacheRef = null;
let redlockRef = null;
let lockClientRef = null;

// 业务查询统一入口：带 MYSQL_QUERY_TIMEOUT_MS 超时（0 表示关闭）
const dbQuery = (sql, params) => runQuery(pool, sql, params, cfg.mysql.queryTimeoutMs);

function makeError(status, code, message, details) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.details = details || {};
  return err;
}

function sendError(res, requestId, err) {
  const status = err.status && Number.isInteger(err.status) ? err.status : 500;
  const code = err.code || (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');
  const message = status === 500 ? '服务器内部错误，请稍后重试' : err.message;
  if (status >= 500) {
    logger.error('request_failed', { request_id: requestId, code, status, message: err.message });
  }
  res.status(status).json({
    ok: false,
    request_id: requestId,
    error: { code, message, retryable: status >= 500, details: err.details || {} },
  });
}

function parsePositiveInt(value, name, { min = 1, max = 2147483647 } = {}) {
  if (value === undefined || value === null || value === '') {
    throw makeError(400, 'VALIDATION_ERROR', `缺少参数：${name}`, { field: name });
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw makeError(400, 'VALIDATION_ERROR', `参数 ${name} 必须是 ${min}-${max} 的整数`, { field: name, value: String(value) });
  }
  return n;
}

function parseLimit(value, def = 20, max = 100) {
  if (value === undefined || value === null || value === '') return def;
  return parsePositiveInt(value, 'limit', { min: 1, max });
}

function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function todayShanghai() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function dateRange(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, d));
  const end = new Date(start.getTime() + 86400000);
  const fmt = (dt) => dt.toISOString().slice(0, 19).replace('T', ' ');
  return [fmt(start), fmt(end)];
}

function buildRuleTip(route, trips, question) {
  if (!trips.length) return `「${route.name}」当天暂无班次，建议换一个日期或线路。`;
  const first = trips[0];
  const last = trips[trips.length - 1];
  const head = `「${route.name}」从 ${route.origin} 开往 ${route.destination}，当天最近一班 ${first.depart_at.slice(11, 16)}，末班 ${last.depart_at.slice(11, 16)}。`;
  return question ? `${head}建议提前 10 分钟到站候车；详细分析暂不可用，请以站牌与现场调度为准。` : head;
}

const app = express();
app.disable('x-powered-by');

// Express 4 不会自动捕获 async 路由的 rejected Promise，统一包一层交给错误中间件
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  const requestId = 'req_' + crypto.randomBytes(6).toString('hex');
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    logger.info('request', {
      request_id: requestId,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: res.statusCode,
      duration_ms: Number(durationMs.toFixed(2)),
    });
  });
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/api/health', wrap(async (req, res) => {
  const requestId = req.requestId;
  let dbState = { status: 'error' };
  try {
    const [rows] = await dbQuery(
      `SELECT VERSION() AS version,
              (SELECT COUNT(*) FROM trips) AS trips,
              (SELECT COUNT(*) FROM shuttle_routes) AS routes,
              (SELECT COUNT(*) FROM reservations) AS reservations`
    );
    dbState = {
      status: 'ok',
      version: rows[0].version,
      database: cfg.mysql.database,
      counts: {
        trips: Number(rows[0].trips),
        routes: Number(rows[0].routes),
        reservations: Number(rows[0].reservations),
      },
    };
  } catch (err) {
    dbState = { status: 'error', message: err.message };
  }

  const redisPing = cacheRef ? await cacheRef.ping() : { ok: false, error: '未初始化' };
  const ollama = await checkOllama(cfg.ollama.host, cfg.ollama.healthTimeoutMs);

  const status = dbState.status !== 'ok' ? 'error' : (redisPing.ok ? (ollama.reachable ? 'ok' : 'degraded') : 'degraded');
  res.status(dbState.status === 'ok' ? 200 : 503).json({
    ok: dbState.status === 'ok',
    status,
    service: 'zhanglv-backend',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    request_id: requestId,
    db: dbState,
    redis: {
      status: redisPing.ok ? 'ok' : 'unavailable',
      latency_ms: redisPing.latency_ms ?? null,
      error: redisPing.error || null,
    },
    ollama: {
      ...ollama,
      model: cfg.ollama.model,
      timeout_ms: cfg.ollama.timeoutMs,
    },
  });
}));

app.get('/api/routes', wrap(async (req, res) => {
  const limit = parseLimit(req.query.limit, 50, 100);
  const params = [];
  const where = [];
  if (req.query.kind !== undefined && req.query.kind !== '') {
    const kinds = ['shuttle', 'commute', 'weekend', 'city_bus'];
    if (!kinds.includes(req.query.kind)) {
      throw makeError(400, 'VALIDATION_ERROR', '参数 kind 只能是 shuttle/commute/weekend/city_bus', { field: 'kind' });
    }
    where.push('kind = ?');
    params.push(req.query.kind);
  }
  if (req.query.origin !== undefined && req.query.origin !== '') {
    const origin = String(req.query.origin).trim().slice(0, 30);
    where.push("origin LIKE ? ESCAPE '\\\\'");
    params.push(`%${origin.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
  }
  const sql = `SELECT id, code, name, origin, destination, kind, distance_km, created_at
                 FROM shuttle_routes
                ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                ORDER BY id ASC LIMIT ?`;
  params.push(limit);
  const started = process.hrtime.bigint();
  const [rows] = await dbQuery(sql, params);
  const dbMs = Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2));
  res.json({
    ok: true,
    request_id: req.requestId,
    data: rows,
    meta: { count: rows.length, limit, db_ms: dbMs },
  });
}));

app.get('/api/trips', wrap(async (req, res) => {
  const routeId = parsePositiveInt(req.query.route_id, 'route_id', { min: 1, max: 4294967295 });
  const date = req.query.date === undefined || req.query.date === '' ? todayShanghai() : String(req.query.date);
  if (!isValidDateStr(date)) {
    throw makeError(400, 'VALIDATION_ERROR', '参数 date 必须是 YYYY-MM-DD', { field: 'date', value: date });
  }
  const limit = parseLimit(req.query.limit, 20, 50);
  const bypassCache = req.query.nocache === '1';
  const cacheKey = `trips:${routeId}:${date}:${limit}`;

  if (!bypassCache && cacheRef) {
    const cached = await cacheRef.get(cacheKey);
    if (cached) {
      let payload;
      try { payload = JSON.parse(cached); } catch (_) { payload = null; }
      if (payload) {
        res.setHeader('X-Cache', 'HIT');
        return res.json({
          ...payload,
          request_id: req.requestId,
          meta: { ...payload.meta, cache: 'hit', cache_key: cacheKey },
        });
      }
    }
  }

  const [start, end] = dateRange(date);
  const sql = `SELECT t.id, t.route_id, r.name AS route_name, DATE_FORMAT(t.depart_at, '%Y-%m-%d %H:%i:%s') AS depart_at,
                      t.capacity, t.status
                 FROM trips t
                 JOIN shuttle_routes r ON r.id = t.route_id
                WHERE t.route_id = ? AND t.depart_at >= ? AND t.depart_at < ?
                ORDER BY t.depart_at ASC
                LIMIT ?`;

  async function loadTrips() {
    const started = process.hrtime.bigint();
    const [rows] = await dbQuery(sql, [routeId, start, end, limit]);
    const dbMs = Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2));
    return { rows, dbMs };
  }

  function basePayload(rows, dbMs) {
    return {
      ok: true,
      request_id: req.requestId,
      data: rows,
      meta: {
        route_id: routeId,
        date,
        limit,
        count: rows.length,
        cache: 'miss',
        db_ms: dbMs,
      },
    };
  }

  // 回源并写缓存：leader（进程内 single-flight 或 Redis 锁持有者）执行一次
  async function loaderWithCacheFill() {
    const { rows, dbMs } = await loadTrips();
    const base = basePayload(rows, dbMs);
    if (cacheRef) {
      const stored = await cacheRef.set(cacheKey, JSON.stringify(base), cfg.cacheTtlSeconds);
      if (!stored) logger.warn('cache_fill_failed', { request_id: req.requestId, cache_key: cacheKey });
    }
    return base;
  }

  async function readCachedTrips() {
    if (!cacheRef) return null;
    const cached = await cacheRef.get(cacheKey);
    if (!cached) return null;
    try { return JSON.parse(cached); } catch (_) { return null; }
  }

  // 跨进程 single-flight（Redis 分布式锁）：多副本部署时同一热 key 全局只放行 1 个回源
  if (!bypassCache && cfg.cacheCoalesce && cfg.cacheDistributedLock && cacheRef) {
    let lockOutcome = null;
    try {
      lockOutcome = await runWithRedisLock({
        key: cacheKey,
        lockClient: lockClientRef || cacheRef,
        readCache: readCachedTrips,
        loader: loaderWithCacheFill,
        lockTtlMs: cfg.cacheLockTtlMs,
        waitMs: cfg.cacheLockWaitMs,
        pollMs: cfg.cacheLockPollMs,
      });
    } catch (err) {
      if (err && (err.code === 'CACHE_LOCK_TIMEOUT' || err.code === 'CACHE_LOCK_UNAVAILABLE')) {
        logger.warn(err.code === 'CACHE_LOCK_TIMEOUT' ? 'cache_lock_timeout' : 'cache_lock_unavailable', {
          request_id: req.requestId,
          cache_key: cacheKey,
          message: err.message,
        });
        // 降级：继续走进程内 single-flight 或逐请求回源，保证请求不被锁故障拖死
      } else {
        throw err;
      }
    }
    if (lockOutcome) {
      const lockMeta = {
        singleflight: 'redis_lock',
        lock_wait_ms: lockOutcome.waited_ms,
        lock_attempts: lockOutcome.attempts,
      };
      if (lockOutcome.outcome === 'leader' || lockOutcome.outcome === 'leader_after_wait') {
        res.setHeader('X-Cache', 'MISS');
        return res.json({
          ...lockOutcome.payload,
          request_id: req.requestId,
          meta: { ...lockOutcome.payload.meta, cache: 'miss', cache_key: cacheKey, ...lockMeta },
        });
      }
      res.setHeader('X-Cache', 'LOCK_WAIT');
      return res.json({
        ...lockOutcome.payload,
        request_id: req.requestId,
        meta: {
          ...lockOutcome.payload.meta,
          cache: 'lock_wait',
          cache_key: cacheKey,
          coalesced_to: lockOutcome.payload.request_id,
          db_ms: 0,
          leader_db_ms: lockOutcome.payload.meta.db_ms,
          ...lockMeta,
        },
      });
    }
  }

  // 热 key 失效/被删除时，同一进程内并发请求只放行一个回源 SQL，其余等待并共享结果
  if (!bypassCache && cfg.cacheCoalesce) {
    const outcome = await cacheFill.run(cacheKey, loaderWithCacheFill);
    const base = outcome.value;
    if (outcome.shared) {
      res.setHeader('X-Cache', 'COALESCED');
      return res.json({
        ...base,
        request_id: req.requestId,
        meta: {
          ...base.meta,
          cache: 'coalesced',
          cache_key: cacheKey,
          coalesced_to: base.request_id,
          db_ms: 0,
          leader_db_ms: base.meta.db_ms,
        },
      });
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json({
      ...base,
      request_id: req.requestId,
      meta: { ...base.meta, cache: 'miss', cache_key: cacheKey },
    });
  }

  // CACHE_COALESCE=0 或 nocache=1：保留旧的逐请求回源行为（用于对照实验）
  const { rows, dbMs } = await loadTrips();
  const payload = basePayload(rows, dbMs);
  payload.meta.cache = bypassCache ? 'bypass' : 'miss';
  if (!bypassCache && cacheRef) {
    const stored = await cacheRef.set(cacheKey, JSON.stringify(payload), cfg.cacheTtlSeconds);
    if (!stored) logger.warn('cache_fill_failed', { request_id: req.requestId, cache_key: cacheKey });
  }
  res.setHeader('X-Cache', bypassCache ? 'BYPASS' : 'MISS');
  res.json(payload);
}));

app.post('/api/reservations', wrap(async (req, res) => {
  const body = req.body || {};
  const userId = parsePositiveInt(body.user_id, 'user_id', { min: 1, max: 18446744073709551615 });
  const tripId = parsePositiveInt(body.trip_id, 'trip_id', { min: 1, max: 18446744073709551615 });
  const seatNo = parsePositiveInt(body.seat_no, 'seat_no', { min: 1, max: 200 });

  const created = await withTransaction(pool, async (tx) => {
    const [trips] = await tx.query('SELECT id, capacity, status FROM trips WHERE id = ? FOR UPDATE', [tripId]);
    if (!trips.length) throw makeError(404, 'TRIP_NOT_FOUND', `班次 ${tripId} 不存在`);
    const trip = trips[0];
    if (trip.status !== 'scheduled') throw makeError(409, 'TRIP_NOT_BOOKABLE', `班次状态为 ${trip.status}，不可预约`);
    if (seatNo > trip.capacity) throw makeError(400, 'VALIDATION_ERROR', `seat_no 超过该班次核载人数 ${trip.capacity}`, { field: 'seat_no', capacity: trip.capacity });

    const [[countRow]] = await tx.query(
      "SELECT COUNT(*) AS booked FROM reservations WHERE trip_id = ? AND status = 'booked'",
      [tripId]
    );
    if (Number(countRow.booked) >= trip.capacity) {
      throw makeError(409, 'TRIP_FULL', `班次 ${tripId} 已满（${countRow.booked}/${trip.capacity}）`);
    }
    try {
      const [result] = await tx.query(
        "INSERT INTO reservations (user_id, trip_id, seat_no, status) VALUES (?, ?, ?, 'booked')",
        [userId, tripId, seatNo]
      );
      const [rows] = await tx.query(
        "SELECT id, user_id, trip_id, seat_no, status, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at FROM reservations WHERE id = ?",
        [result.insertId]
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        throw makeError(409, 'SEAT_TAKEN', `班次 ${tripId} 的座位 ${seatNo} 已被占用`);
      }
      if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
        throw makeError(404, 'USER_NOT_FOUND', `用户 ${userId} 不存在`);
      }
      throw err;
    }
  }, { queryTimeoutMs: cfg.mysql.queryTimeoutMs });

  res.status(201).json({ ok: true, request_id: req.requestId, data: created });
}));

app.post('/api/assistant/tip', wrap(async (req, res) => {
  const body = req.body || {};
  const routeId = parsePositiveInt(body.route_id, 'route_id', { min: 1, max: 4294967295 });
  const date = body.date === undefined || body.date === '' ? todayShanghai() : String(body.date);
  if (!isValidDateStr(date)) throw makeError(400, 'VALIDATION_ERROR', '参数 date 必须是 YYYY-MM-DD', { field: 'date' });
  let question = body.question === undefined || body.question === null ? '' : String(body.question).trim();
  if (question.length > 300) throw makeError(400, 'VALIDATION_ERROR', '参数 question 最长 300 字', { field: 'question' });
  question = question.replace(/\s+/g, ' ');

  const [routeRows] = await dbQuery(
    'SELECT id, code, name, origin, destination, kind, distance_km FROM shuttle_routes WHERE id = ?',
    [routeId]
  );
  if (!routeRows.length) throw makeError(404, 'ROUTE_NOT_FOUND', `线路 ${routeId} 不存在`);
  const route = routeRows[0];

  const [start, end] = dateRange(date);
  const [tripRows] = await dbQuery(
    `SELECT id, DATE_FORMAT(depart_at, '%Y-%m-%d %H:%i:%s') AS depart_at, capacity, status
       FROM trips WHERE route_id = ? AND depart_at >= ? AND depart_at < ?
      ORDER BY depart_at ASC LIMIT 5`,
    [routeId, start, end]
  );

  const scheduleText = tripRows.length
    ? tripRows.map((t) => `${t.depart_at.slice(11, 16)}（${t.status}，核载${t.capacity}）`).join('；')
    : '当天暂无班次';
  const prompt = [
    '你是校园出行助手，请用不超过 40 个汉字给出具体、可靠的候车建议，只输出一句话，不要编造未提供的班次。',
    `线路：${route.name}（${route.origin} → ${route.destination}，${route.distance_km} 公里）`,
    `日期：${date}`,
    `班次：${scheduleText}`,
    question ? `学生问题：${question}` : '学生问题：今天什么时候出门比较合适？',
  ].join('\n');

  const t0 = process.hrtime.bigint();
  const context = { route, date, next_trips: tripRows };
  try {
    const result = await generateWithOllama({
      host: cfg.ollama.host,
      model: cfg.ollama.model,
      prompt,
      timeoutMs: cfg.ollama.timeoutMs,
      maxTokens: 60,
    });
    const totalMs = Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1));
    logger.info('assistant_tip', { request_id: req.requestId, ok: true, model: result.model, latency_ms: totalMs });
    res.json({
      ok: true,
      request_id: req.requestId,
      model: result.model,
      answer: result.answer,
      latency_ms: totalMs,
      context,
      fallback: null,
    });
  } catch (err) {
    if (!(err instanceof OllamaError)) throw err;
    const totalMs = Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1));
    const suggestion = buildRuleTip(route, tripRows, question);
    logger.warn('assistant_tip_degraded', {
      request_id: req.requestId, code: err.code, status: err.status, latency_ms: totalMs,
    });
    res.status(err.status).json({
      ok: false,
      request_id: req.requestId,
      error: { code: err.code, message: err.message, retryable: true, details: err.details },
      latency_ms: totalMs,
      fallback: { mode: 'rule', suggestion },
      context,
    });
  }
}));

app.use('/api', (req, res) => {
  res.status(404).json({
    ok: false,
    request_id: req.requestId,
    error: { code: 'NOT_FOUND', message: `接口不存在：${req.method} ${req.originalUrl.split('?')[0]}`, retryable: false, details: {} },
  });
});

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    request_id: req.requestId,
    error: { code: 'NOT_FOUND', message: `资源不存在：${req.method} ${req.originalUrl.split('?')[0]}`, retryable: false, details: {} },
  });
});

app.use((err, req, res, next) => {
  const requestId = req.requestId || 'req_unknown';
  if (err && err.type === 'entity.parse.failed') {
    return sendError(res, requestId, makeError(400, 'INVALID_JSON', '请求体不是合法 JSON'));
  }
  if (err && err.type === 'entity.too.large') {
    return sendError(res, requestId, makeError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1MB 限制'));
  }
  return sendError(res, requestId, normalizeMysqlError(err, cfg.mysql.queryTimeoutMs) || makeError(500, 'INTERNAL_ERROR', '未知错误'));
});

(async () => {
  cacheRef = await createCache(cfg.redisUrl, logger);
  if (cfg.cacheDistributedLock && !['redis', 'redlock'].includes(cfg.cacheLockBackend)) {
    throw new Error(`CACHE_LOCK_BACKEND 只能是 redis 或 redlock，当前为 ${cfg.cacheLockBackend}`);
  }
  if (cfg.cacheDistributedLock && cfg.cacheLockBackend === 'redlock') {
    redlockRef = createRedlockLockClient({ urls: cfg.cacheRedlockUrls, logger });
    await redlockRef.connect();
    lockClientRef = redlockRef;
  } else {
    lockClientRef = cacheRef;
  }
  const server = app.listen(cfg.port, () => {
    logger.info('server_started', {
      port: cfg.port,
      redis_connected: cacheRef.connected,
      mysql: `${cfg.mysql.host}:${cfg.mysql.port}/${cfg.mysql.database}`,
      mysql_query_timeout_ms: cfg.mysql.queryTimeoutMs,
      cache_coalesce: cfg.cacheCoalesce,
      cache_distributed_lock: cfg.cacheDistributedLock,
      cache_lock_backend: redlockRef ? 'redlock' : 'redis',
      cache_redlock_nodes: redlockRef ? redlockRef.nodeCount : 0,
      cache_lock_ttl_ms: cfg.cacheLockTtlMs,
      cache_lock_wait_ms: cfg.cacheLockWaitMs,
      cache_lock_poll_ms: cfg.cacheLockPollMs,
    });
    console.log(`[mysql-api] listening on http://0.0.0.0:${cfg.port} (mysql=${cfg.mysql.host}:${cfg.mysql.port}/${cfg.mysql.database}, redis_connected=${cacheRef.connected})`);
  });

  async function shutdown(signal) {
    logger.info('server_stopping', { signal });
    server.close(async () => {
      try { await pool.end(); } catch (_) { /* ignore */ }
      try { if (redlockRef) await redlockRef.quit(); } catch (_) { /* ignore */ }
      try { await cacheRef.quit(); } catch (_) { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
})().catch((err) => {
  logger.error('server_start_failed', { message: err.message });
  console.error('[mysql-api] failed to start:', err);
  process.exit(1);
});
