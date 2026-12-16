'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  runWithRedisLock,
  lockKeyFor,
  CacheLockError,
} = require('../mysql-api/lib/singleflight-lock');

function createFakeLock() {
  const held = new Map();
  const stats = { acquired: 0, released: 0, busy: 0, badReleases: 0 };
  return {
    held,
    stats,
    async acquireLock(lockKey, token) {
      if (held.has(lockKey)) {
        stats.busy += 1;
        return false;
      }
      held.set(lockKey, token);
      stats.acquired += 1;
      return true;
    },
    async releaseLock(lockKey, token) {
      if (held.get(lockKey) === token) {
        held.delete(lockKey);
        stats.released += 1;
        return true;
      }
      stats.badReleases += 1;
      return false;
    },
  };
}

test('lock key uses lock:sf: prefix', () => {
  assert.equal(lockKeyFor('trips:7:2026-12-20:20'), 'lock:sf:trips:7:2026-12-20:20');
});

test('抢到锁的请求回源一次、回填缓存并释放锁', async () => {
  const lock = createFakeLock();
  const cache = new Map();
  let loads = 0;
  const key = 'trips:7:2026-12-20:20';

  const result = await runWithRedisLock({
    key,
    lockClient: lock,
    readCache: async () => cache.get(key) || null,
    loader: async () => {
      loads += 1;
      const payload = { ok: true, request_id: 'req_1' };
      cache.set(key, payload);
      return payload;
    },
    now: () => 0,
    sleepFn: async () => {},
  });

  assert.equal(result.outcome, 'leader');
  assert.equal(result.attempts, 1);
  assert.equal(loads, 1);
  assert.equal(lock.held.size, 0, '回源后应释放锁');
  assert.equal(lock.stats.released, 1);
  assert.deepEqual(cache.get(key), { ok: true, request_id: 'req_1' });
});

test('双重检查：拿到锁后发现缓存已回填则不再回源', async () => {
  const lock = createFakeLock();
  const existing = { ok: true, request_id: 'req_prev' };
  let loads = 0;

  const result = await runWithRedisLock({
    key: 'trips:7',
    lockClient: lock,
    readCache: async () => existing,
    loader: async () => {
      loads += 1;
      return { ok: true };
    },
    now: () => 0,
    sleepFn: async () => {},
  });

  assert.equal(result.outcome, 'hit_after_lock');
  assert.equal(loads, 0);
  assert.equal(result.payload.request_id, 'req_prev');
  assert.equal(lock.held.size, 0);
});

test('同 key 并发争抢：只有 leader 回源，跟随者等待缓存回填并共享结果', async () => {
  const lock = createFakeLock();
  const cache = new Map();
  const key = 'trips:7:2026-12-20:20';
  let loads = 0;
  let releaseLoader;
  const gate = new Promise((resolve) => { releaseLoader = resolve; });
  let clock = 0;
  const sleepFn = async (ms) => {
    clock += ms;
    await new Promise((r) => setImmediate(r));
  };
  let tokenSeq = 0;
  const buildOpts = () => ({
    key,
    lockClient: lock,
    readCache: async () => cache.get(key) || null,
    loader: async () => {
      loads += 1;
      await gate;
      const payload = { ok: true, request_id: 'req_leader' };
      cache.set(key, payload);
      return payload;
    },
    lockTtlMs: 4000,
    waitMs: 1500,
    pollMs: 25,
    now: () => clock,
    sleepFn,
    random: () => 0,
    tokenFactory: () => `tok-${++tokenSeq}`,
  });

  const leaderP = runWithRedisLock(buildOpts());
  while (lock.held.size === 0 || loads === 0) await new Promise((r) => setImmediate(r));
  const followerP = runWithRedisLock(buildOpts());
  while (lock.stats.busy < 1) await new Promise((r) => setImmediate(r));
  releaseLoader();
  const [leaderRes, followerRes] = await Promise.all([leaderP, followerP]);

  assert.equal(loads, 1, 'MySQL 回源应只执行一次');
  assert.equal(lock.stats.acquired, 1);
  assert.equal(leaderRes.outcome, 'leader');
  assert.ok(['lock_wait', 'hit_after_lock'].includes(followerRes.outcome), `跟随者结果：${followerRes.outcome}`);
  assert.equal(followerRes.payload.request_id, 'req_leader');
  assert.equal(lock.held.size, 0);
});

test('leader 回源失败会释放锁，等待者可接手重试成功', async () => {
  const lock = createFakeLock();
  const cache = new Map();
  const key = 'trips:7';
  let loads = 0;
  let failLeader;
  const gate = new Promise((_, reject) => { failLeader = reject; });
  let clock = 0;
  const sleepFn = async (ms) => {
    clock += ms;
    await new Promise((r) => setImmediate(r));
  };
  let tokenSeq = 0;
  const buildOpts = () => ({
    key,
    lockClient: lock,
    readCache: async () => cache.get(key) || null,
    loader: async () => {
      loads += 1;
      if (loads === 1) await gate;
      const payload = { ok: true, request_id: `req_${loads}` };
      cache.set(key, payload);
      return payload;
    },
    lockTtlMs: 4000,
    waitMs: 1500,
    pollMs: 25,
    now: () => clock,
    sleepFn,
    random: () => 0,
    tokenFactory: () => `tok-${++tokenSeq}`,
  });

  const leaderP = runWithRedisLock(buildOpts()).then(
    (r) => ({ ok: true, r }),
    (e) => ({ ok: false, e })
  );
  while (lock.held.size === 0 || loads === 0) await new Promise((r) => setImmediate(r));
  const followerP = runWithRedisLock(buildOpts());
  while (lock.stats.busy < 1) await new Promise((r) => setImmediate(r));
  failLeader(new Error('db down'));
  const followerRes = await followerP;
  const leaderOut = await leaderP;

  assert.equal(leaderOut.ok, false);
  assert.match(leaderOut.e.message, /db down/);
  assert.equal(loads, 2);
  assert.equal(followerRes.outcome, 'leader_after_wait');
  assert.equal(followerRes.payload.request_id, 'req_2');
  assert.equal(lock.held.size, 0, '失败后锁也必须释放');
});

test('等待超过 waitMs 抛 CACHE_LOCK_TIMEOUT 且不访问数据库', async () => {
  const lock = createFakeLock();
  await lock.acquireLock(lockKeyFor('trips:7'), 'other-instance-token', 10000);
  let clock = 0;
  let loads = 0;
  const sleepFn = async (ms) => {
    clock += ms;
    await new Promise((r) => setImmediate(r));
  };

  await assert.rejects(
    runWithRedisLock({
      key: 'trips:7',
      lockClient: lock,
      readCache: async () => null,
      loader: async () => {
        loads += 1;
        return { ok: true };
      },
      lockTtlMs: 4000,
      waitMs: 100,
      pollMs: 25,
      now: () => clock,
      sleepFn,
      random: () => 0,
    }),
    (err) => err instanceof CacheLockError
      && err.code === 'CACHE_LOCK_TIMEOUT'
      && err.details.attempts >= 2
  );

  assert.equal(loads, 0, '等待超时不应自行回源');
  assert.equal(lock.held.get('lock:sf:trips:7'), 'other-instance-token', '不能删除其他实例的锁');
});

test('Redis 锁不可用时抛 CACHE_LOCK_UNAVAILABLE 供上层降级', async () => {
  const lock = {
    async acquireLock() {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'REDIS_UNAVAILABLE';
      throw err;
    },
    async releaseLock() { return false; },
  };

  await assert.rejects(
    runWithRedisLock({
      key: 'trips:7',
      lockClient: lock,
      readCache: async () => null,
      loader: async () => ({ ok: true }),
      now: () => 0,
      sleepFn: async () => {},
    }),
    (err) => err instanceof CacheLockError
      && err.code === 'CACHE_LOCK_UNAVAILABLE'
      && err.details.cause_code === 'REDIS_UNAVAILABLE'
  );
});
