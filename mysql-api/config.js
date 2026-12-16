'use strict';

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 允许 0：MYSQL_QUERY_TIMEOUT_MS=0 表示关闭查询超时（仅用于修复前对照实验）
function nonNegative(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function loadConfig() {
  return {
    port: num(process.env.API_PORT, 3001),
    mysql: {
      host: process.env.MYSQL_HOST || '127.0.0.1',
      port: num(process.env.MYSQL_PORT, 3307),
      user: process.env.MYSQL_USER || 'zhanglv',
      password: process.env.MYSQL_PASSWORD || 'zhanglv_pass', // 仅本地演示默认口令，生产请用环境变量覆盖
      database: process.env.MYSQL_DATABASE || 'zhanglv',
      connectionLimit: num(process.env.MYSQL_POOL_SIZE, 10),
      connectTimeout: num(process.env.MYSQL_CONNECT_TIMEOUT_MS, 2000),
      queryTimeoutMs: nonNegative(process.env.MYSQL_QUERY_TIMEOUT_MS, 3000),
      waitForConnections: true,
      charset: 'utf8mb4',
      dateStrings: true,
    },
    redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6380',
    cacheTtlSeconds: num(process.env.CACHE_TTL_SECONDS, 60),
    cacheCoalesce: !['0', 'false', 'FALSE'].includes(String(process.env.CACHE_COALESCE ?? '1')),
    // 跨进程 single-flight 开关：0=只用进程内 Map（默认）；1=再加 Redis 分布式锁，多副本也只有一个回源
    cacheDistributedLock: ['1', 'true', 'TRUE'].includes(String(process.env.CACHE_DISTRIBUTED_LOCK ?? '0')),
    // 分布式锁后端：redis=单实例 SET NX PX（默认）；redlock=多个独立 Redis 主节点多数派
    cacheLockBackend: String(process.env.CACHE_LOCK_BACKEND || 'redis').trim().toLowerCase(),
    cacheRedlockUrls: String(process.env.CACHE_REDLOCK_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    cacheLockTtlMs: num(process.env.CACHE_LOCK_TTL_MS, 4000),
    cacheLockWaitMs: num(process.env.CACHE_LOCK_WAIT_MS, 1500),
    cacheLockPollMs: num(process.env.CACHE_LOCK_POLL_MS, 25),
    ollama: {
      host: (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
      model: process.env.OLLAMA_MODEL || 'qwen2.5:0.5b',
      timeoutMs: num(process.env.OLLAMA_TIMEOUT_MS, 90000),
      healthTimeoutMs: num(process.env.OLLAMA_HEALTH_TIMEOUT_MS, 1200),
    },
    logDir: process.env.MYSQL_API_LOG_DIR || path.join(__dirname, 'logs'),
  };
}

module.exports = { loadConfig };
