'use strict';

/**
 * 把底层 MySQL 驱动错误映射为稳定的 HTTP 错误：
 * - 查询/连接超时（PROTOCOL_SEQUENCE_TIMEOUT / ETIMEDOUT）-> 504 MYSQL_TIMEOUT
 * - 连接不可用类错误 -> 503 MYSQL_UNAVAILABLE
 * - 已有 status 的业务错误原样返回
 */
function normalizeMysqlError(err, timeoutMs) {
  if (!err || err.status) return err;

  const code = err.code || '';
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ETIMEDOUT') {
    const e = new Error(`MySQL 查询超过 ${timeoutMs} ms 未响应，请稍后重试`);
    e.status = 504;
    e.code = 'MYSQL_TIMEOUT';
    e.details = { timeout_ms: timeoutMs, driver_code: code };
    return e;
  }

  const unavailableCodes = [
    'ECONNREFUSED',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'ECONNRESET',
    'PROTOCOL_CONNECTION_LOST',
    'ER_ACCESS_DENIED_ERROR',
    'POOL_CLOSED',
  ];
  if (unavailableCodes.includes(code)) {
    const e = new Error('MySQL 暂不可用，请稍后重试');
    e.status = 503;
    e.code = 'MYSQL_UNAVAILABLE';
    e.details = { driver_code: code };
    return e;
  }

  return err;
}

module.exports = { normalizeMysqlError };
