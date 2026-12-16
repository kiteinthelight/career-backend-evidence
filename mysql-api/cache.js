'use strict';

const { createClient } = require('redis');
// 仅当锁值等于自己的 token 时才删除：避免锁过期后误删其他实例重新获得的锁（与 singleflight-lock 共用同一段 Lua）
const { RELEASE_LOCK_LUA } = require('./lib/singleflight-lock');

/**
 * Redis 缓存包装：连接失败时降级为“无缓存直查数据库”，不阻塞服务启动。
 */
async function createCache(redisUrl, logger) {
  const client = createClient({
    url: redisUrl,
    socket: {
      connectTimeout: 2000,
      reconnectStrategy: (retries) => (retries > 3 ? false : Math.min(200 * retries, 1000)),
    },
  });

  let connected = false;
  client.on('error', (err) => {
    if (logger) logger.warn('redis_error', { message: err.message });
  });

  try {
    await client.connect();
    connected = true;
  } catch (err) {
    if (logger) logger.warn('redis_connect_failed', { message: err.message, url: redisUrl });
  }

  function msSince(start) {
    return Number(process.hrtime.bigint() - start) / 1e6;
  }

  return {
    get connected() { return connected; },
    async get(key) {
      if (!connected) return null;
      try { return await client.get(key); } catch (err) { connected = false; return null; }
    },
    async set(key, value, ttlSeconds) {
      if (!connected) return false;
      try { await client.set(key, value, { EX: ttlSeconds }); return true; } catch (err) { connected = false; return false; }
    },
    /**
     * 跨进程互斥锁：SET lockKey token NX PX ttlMs。
     * 返回 true 表示抢到锁；false 表示锁被其他实例占用；Redis 不可用时抛 code=REDIS_UNAVAILABLE。
     */
    async acquireLock(lockKey, token, ttlMs) {
      if (!connected) {
        const err = new Error('Redis 未连接，无法获取分布式锁');
        err.code = 'REDIS_UNAVAILABLE';
        throw err;
      }
      try {
        const reply = await client.set(lockKey, token, { NX: true, PX: ttlMs });
        return reply === 'OK';
      } catch (err) {
        connected = false;
        const wrapped = new Error(err.message);
        wrapped.code = 'REDIS_UNAVAILABLE';
        throw wrapped;
      }
    },
    /** 释放锁：Lua 比较 token 后再 DEL（原子），不是自己的锁不会删。 */
    async releaseLock(lockKey, token) {
      if (!connected) return false;
      try {
        const removed = await client.eval(RELEASE_LOCK_LUA, { keys: [lockKey], arguments: [token] });
        return Number(removed) === 1;
      } catch (err) {
        connected = false;
        if (logger) logger.warn('redis_lock_release_failed', { message: err.message, lock_key: lockKey });
        return false;
      }
    },
    async ping() {
      if (!connected) return { ok: false, error: '未连接' };
      const t0 = process.hrtime.bigint();
      try {
        const pong = await client.ping();
        return { ok: pong === 'PONG', latency_ms: Number((msSince(t0)).toFixed(2)) };
      } catch (err) {
        connected = false;
        return { ok: false, error: err.message };
      }
    },
    async quit() {
      try { await client.quit(); } catch (_) { /* ignore */ }
    },
  };
}

/**
 * 单进程内的 single-flight：同一 key 的并发回源只放行一个 loader，
 * 其余请求等待同一个 Promise 并共享结果。多实例部署时需改用分布式锁。
 */
function createSingleFlight() {
  const inflight = new Map();
  return {
    async run(key, loader) {
      if (inflight.has(key)) {
        const value = await inflight.get(key);
        return { value, shared: true };
      }
      const promise = Promise.resolve().then(loader);
      inflight.set(key, promise);
      try {
        const value = await promise;
        return { value, shared: false };
      } finally {
        inflight.delete(key);
      }
    },
    get pending() { return inflight.size; },
  };
}

module.exports = { createCache, createSingleFlight };
