'use strict';

const mysql = require('mysql2/promise');

function createPool(mysqlConfig) {
  return mysql.createPool({
    ...mysqlConfig,
    waitForConnections: true,
    queueLimit: 0,
  });
}

/**
 * 统一执行查询并按需附加 mysql2 的 query timeout。
 * timeoutMs <= 0 时保持旧行为（不设超时），便于做修复前对照实验。
 */
function runQuery(executor, sql, params, timeoutMs) {
  const ms = Number(timeoutMs);
  if (Number.isFinite(ms) && ms > 0) {
    return executor.query({ sql, timeout: ms }, params);
  }
  return executor.query(sql, params);
}

async function withTransaction(pool, fn, options = {}) {
  const queryTimeoutMs = Number(options.queryTimeoutMs) || 0;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const tx = {
      connection: conn,
      query: (sql, params) => runQuery(conn, sql, params, queryTimeoutMs),
    };
    const result = await fn(tx);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* ignore rollback error */ }
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { createPool, runQuery, withTransaction };
