'use strict';

const crypto = require('crypto');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CacheLockError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CacheLockError';
    this.code = code;
    this.details = details;
  }
}

function lockKeyFor(cacheKey) {
  return `lock:sf:${cacheKey}`;
}

/**
 * 跨进程（多副本）single-flight：Redis SET NX PX 锁 + 双重检查 + 轮询缓存。
 *
 * 流程：
 *   1. SET lock:sf:{key} token NX PX lockTtlMs 抢锁；
 *   2. 抢到者先再读一次缓存（双重检查），仍未命中才执行 loader 并回填缓存，
 *      最后用 Lua 比较 token 后释放锁（只删自己的锁）；
 *   3. 未抢到者不访问 MySQL，轮询缓存（pollMs + 0~pollMs 随机抖动）等待回填；
 *      等待期间若锁已释放（leader 失败）会再次尝试抢锁接手；
 *   4. 超过 waitMs 仍未拿到缓存 → 抛 CACHE_LOCK_TIMEOUT，由调用方决定降级；
 *      Redis 不可用 → 抛 CACHE_LOCK_UNAVAILABLE，由调用方降级到进程内 single-flight。
 *
 * 依赖注入（lockClient / readCache / loader / 时钟 / sleep）便于单元测试。
 */
async function runWithRedisLock({
  key,
  lockClient,
  readCache,
  loader,
  lockTtlMs = 4000,
  waitMs = 1500,
  pollMs = 25,
  now = Date.now,
  sleepFn = sleep,
  random = Math.random,
  tokenFactory = () => crypto.randomUUID(),
}) {
  const lockKey = lockKeyFor(key);
  const token = tokenFactory();
  const started = now();
  const deadline = started + waitMs;
  let waited = false;
  let attempts = 0;

  for (;;) {
    attempts += 1;
    let acquired;
    try {
      acquired = await lockClient.acquireLock(lockKey, token, lockTtlMs);
    } catch (err) {
      throw new CacheLockError('CACHE_LOCK_UNAVAILABLE', `Redis 分布式锁不可用：${err && err.message}`, {
        lock_key: lockKey,
        cause_code: (err && err.code) || null,
      });
    }

    if (acquired) {
      try {
        // 双重检查：首次读缓存未命中后、拿到锁之前，其他实例可能已经回填
        const cached = await readCache();
        if (cached) {
          return { payload: cached, outcome: 'hit_after_lock', attempts, waited_ms: now() - started };
        }
        const payload = await loader();
        return { payload, outcome: waited ? 'leader_after_wait' : 'leader', attempts, waited_ms: now() - started };
      } finally {
        try {
          await lockClient.releaseLock(lockKey, token);
        } catch (_) {
          // 释放失败时依赖 lockTtlMs 自动过期，不覆盖业务结果
        }
      }
    }

    // 未抢到锁：其他实例正在回源；先看一次缓存，leader 可能已回填
    const cachedNow = await readCache();
    if (cachedNow) {
      return { payload: cachedNow, outcome: 'lock_wait', attempts, waited_ms: now() - started };
    }

    if (now() >= deadline) {
      throw new CacheLockError('CACHE_LOCK_TIMEOUT', `等待缓存回填超过 ${waitMs} ms`, {
        lock_key: lockKey,
        waited_ms: now() - started,
        attempts,
      });
    }

    waited = true;
    const jitter = Math.floor(random() * pollMs);
    await sleepFn(pollMs + jitter);
    const cachedAfterSleep = await readCache();
    if (cachedAfterSleep) {
      return { payload: cachedAfterSleep, outcome: 'lock_wait', attempts, waited_ms: now() - started };
    }
  }
}

module.exports = {
  runWithRedisLock,
  lockKeyFor,
  CacheLockError,
  RELEASE_LOCK_LUA: [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  return redis.call("DEL", KEYS[1])',
    'else',
    '  return 0',
    'end',
  ].join('\n'),
};
