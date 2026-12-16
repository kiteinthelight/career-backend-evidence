'use strict';

/**
 * 临时 Redis 容器 / Redis 管理连接 / MySQL 语句级计数 / HTTP 请求摘要
 * 供 Redis 主从切换与 Redlock 两个实测脚本共用；只操作临时容器（zl-exp-*），
 * 不动 docker compose 中正在运行的 zhanglv-mysql / zhanglv-redis / zhanglv-api。
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const mysql = require('mysql2/promise');
const { createClient } = require('redis');
const { sleep, round, summarize, mysqlConfig } = require('./experiment-utils');

const execFileAsync = promisify(execFile);

async function docker(args, { timeout = 60000 } = {}) {
  const { stdout, stderr } = await execFileAsync('docker', args, { timeout, windowsHide: true });
  return { stdout: String(stdout).trim(), stderr: String(stderr).trim() };
}

async function createNetwork(name) {
  await docker(['network', 'create', name]);
}

async function removeNetwork(name) {
  try { await docker(['network', 'rm', name]); } catch (_) { /* ignore */ }
}

async function runRedisContainer({ name, network = null, aliases = [], hostPort, args = [], publish = true }) {
  const cmd = ['run', '-d', '--name', name];
  if (network) {
    cmd.push('--network', network);
    for (const alias of aliases) cmd.push('--network-alias', alias);
  }
  if (publish) cmd.push('-p', `127.0.0.1:${hostPort}:6379`);
  cmd.push('redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no', ...args);
  await docker(cmd);
}

async function rmContainer(name) {
  try { await docker(['rm', '-f', name]); } catch (_) { /* ignore */ }
}

async function connectAdmin(port) {
  const client = createClient({
    url: `redis://127.0.0.1:${port}`,
    disableOfflineQueue: true,
    socket: { connectTimeout: 2000, reconnectStrategy: false },
  });
  client.on('error', () => { /* 节点被下线时预期报错，忽略 */ });
  await client.connect();
  return client;
}

async function waitRedisReady(port, { timeoutMs = 10000 } = {}) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    let client = null;
    try {
      client = await connectAdmin(port);
      const pong = await client.ping();
      if (pong === 'PONG') return client;
    } catch (err) {
      lastErr = err;
    }
    if (client) { try { await client.quit(); } catch (_) { /* ignore */ } }
    await sleep(150);
  }
  throw new Error(`等待 Redis 127.0.0.1:${port} 就绪超时：${lastErr && lastErr.message}`);
}

async function redisInfoReplication(admin) {
  return String(await admin.sendCommand(['INFO', 'replication']));
}

async function waitReplicationUp(admin, { timeoutMs = 10000 } = {}) {
  const started = Date.now();
  let info = '';
  while (Date.now() - started < timeoutMs) {
    try {
      info = await redisInfoReplication(admin);
      if (/master_link_status:up/.test(info)) return Date.now() - started;
    } catch (_) { /* ignore */ }
    await sleep(100);
  }
  throw new Error(`等待主从复制 up 超时：${info.slice(0, 200)}`);
}

async function waitReplicationDown(admin, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  let info = '';
  while (Date.now() - started < timeoutMs) {
    try {
      info = await redisInfoReplication(admin);
      if (/master_link_status:down/.test(info)) return Date.now() - started;
    } catch (_) { /* ignore */ }
    await sleep(50);
  }
  throw new Error(`等待主从复制断开超时：${info.slice(0, 200)}`);
}

async function createRootConnection() {
  return mysql.createConnection(mysqlConfig({
    user: process.env.MYSQL_ROOT_USER || 'root',
    password: process.env.MYSQL_ROOT_PASSWORD || 'root_pass_change_me',
    allowPublicKeyRetrieval: true,
  }));
}

function createQueryLog(conn) {
  const FILTER = "command_type = 'Query' AND CONVERT(argument USING utf8mb4) LIKE '%AS route_name%' AND CONVERT(argument USING utf8mb4) LIKE '%FROM trips t%'";
  return {
    async resetAndStart() {
      await conn.query("SET GLOBAL log_output = 'TABLE'");
      await conn.query('SET GLOBAL general_log = OFF');
      await conn.query('TRUNCATE TABLE mysql.general_log');
      await conn.query('SET GLOBAL general_log = ON');
    },
    async stopAndCount() {
      await conn.query('SET GLOBAL general_log = OFF');
      await sleep(40);
      const [[row]] = await conn.query(`SELECT COUNT(*) AS c FROM mysql.general_log WHERE ${FILTER}`);
      return Number(row.c || 0);
    },
    async close() {
      try { await conn.query('SET GLOBAL general_log = OFF'); } catch (_) { /* ignore */ }
      try { await conn.end(); } catch (_) { /* ignore */ }
    },
  };
}

async function requestJson(url, timeoutMs = 15000) {
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { /* ignore */ }
    return {
      ok: res.ok,
      status: res.status,
      ms: round(Date.now() - started, 2),
      x_cache: res.headers.get('x-cache'),
      rows: body && Array.isArray(body.data) ? body.data.length : null,
      request_id: (body && body.request_id) || null,
      error_code: body && body.error ? body.error.code : null,
      body_ok: body ? body.ok === true : false,
      meta_cache: body && body.meta ? body.meta.cache || null : null,
      singleflight: body && body.meta ? body.meta.singleflight || null : null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: round(Date.now() - started, 2),
      x_cache: null,
      rows: null,
      request_id: null,
      error_code: `${err.name}: ${err.message}`,
      body_ok: false,
      meta_cache: null,
      singleflight: null,
    };
  }
}

function summarizeResponses(responses, expectedRows) {
  const xCache = { HIT: 0, MISS: 0, LOCK_WAIT: 0, COALESCED: 0, BYPASS: 0, OTHER: 0 };
  const ids = new Set();
  const singleflight = {};
  let http200 = 0;
  let rowsOk = 0;
  for (const r of responses) {
    if (r.status === 200) http200 += 1;
    if (r.rows === expectedRows) rowsOk += 1;
    if (r.request_id) ids.add(r.request_id);
    const key = Object.prototype.hasOwnProperty.call(xCache, String(r.x_cache)) ? String(r.x_cache) : 'OTHER';
    xCache[key] += 1;
    const sfKey = r.singleflight || 'none';
    singleflight[sfKey] = (singleflight[sfKey] || 0) + 1;
  }
  return {
    total: responses.length,
    http_200: http200,
    rows_expected: rowsOk,
    unique_request_ids: ids.size,
    x_cache: xCache,
    singleflight,
    latency_ms: summarize(responses.map((r) => r.ms)),
    errors: responses.filter((r) => !r.ok).length,
    error_codes: [...new Set(responses.map((r) => r.error_code).filter(Boolean))],
  };
}

module.exports = {
  docker,
  createNetwork,
  removeNetwork,
  runRedisContainer,
  rmContainer,
  connectAdmin,
  waitRedisReady,
  redisInfoReplication,
  waitReplicationUp,
  waitReplicationDown,
  createRootConnection,
  createQueryLog,
  requestJson,
  summarizeResponses,
};
