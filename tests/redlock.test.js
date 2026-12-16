'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRedlock } = require('../mysql-api/lib/redlock');

function createFakeNodes(count) {
  const nodes = [];
  for (let i = 0; i < count; i += 1) {
    const held = new Map();
    const stats = { sets: 0, releases: 0, errors: 0 };
    nodes.push({
      held,
      stats,
      failSet: false,
      async trySet(key, token) {
        stats.sets += 1;
        if (this.failSet) {
          stats.errors += 1;
          throw new Error('node down');
        }
        if (held.has(key)) return false;
        held.set(key, token);
        return true;
      },
      async release(key, token) {
        stats.releases += 1;
        if (held.get(key) === token) {
          held.delete(key);
          return true;
        }
        return false;
      },
    });
  }
  return nodes;
}

test('Redlock：3 节点全部成功才持有锁，释放后全部清空', async () => {
  const nodes = createFakeNodes(3);
  const redlock = createRedlock({ nodes });
  const key = 'lock:sf:trips:7';
  const token = 'tok-1';

  const acquired = await redlock.acquireLock(key, token, 4000);
  assert.equal(acquired, true);
  assert.equal(redlock.quorum, 2);
  assert.equal(nodes.every((n) => n.held.get(key) === token), true);

  const released = await redlock.releaseLock(key, token);
  assert.equal(released, true);
  assert.equal(nodes.every((n) => n.held.has(key) === false), true);
});

test('Redlock：1 个节点故障时仍可凭 2/3 多数派获得锁并释放', async () => {
  const nodes = createFakeNodes(3);
  nodes[1].failSet = true;
  const redlock = createRedlock({ nodes });
  const key = 'lock:sf:trips:7';
  const token = 'tok-2';

  const acquired = await redlock.acquireLock(key, token, 4000);
  assert.equal(acquired, true);
  assert.equal(nodes[0].held.get(key), token);
  assert.equal(nodes[1].held.has(key), false);
  assert.equal(nodes[2].held.get(key), token);

  const released = await redlock.releaseLock(key, token);
  assert.equal(released, true);
  assert.equal(nodes[0].held.has(key), false);
  assert.equal(nodes[2].held.has(key), false);
});

test('Redlock：锁被其他持有者占用时返回 false，且不会误删他人锁', async () => {
  const nodes = createFakeNodes(3);
  nodes.forEach((n) => n.held.set('lock:sf:trips:7', 'other-token'));
  const redlock = createRedlock({ nodes });

  const acquired = await redlock.acquireLock('lock:sf:trips:7', 'my-token', 4000);
  assert.equal(acquired, false);
  assert.equal(nodes.every((n) => n.held.get('lock:sf:trips:7') === 'other-token'), true);

  const released = await redlock.releaseLock('lock:sf:trips:7', 'my-token');
  assert.equal(released, false);
  assert.equal(nodes.every((n) => n.held.get('lock:sf:trips:7') === 'other-token'), true);
});

test('Redlock：多数派不可达抛 REDIS_UNAVAILABLE，并回滚已写入的部分锁', async () => {
  const nodes = createFakeNodes(3);
  nodes[0].failSet = true;
  nodes[1].failSet = true;
  const redlock = createRedlock({ nodes });
  const key = 'lock:sf:trips:7';

  await assert.rejects(
    redlock.acquireLock(key, 'tok-3', 4000),
    (err) => err && err.code === 'REDIS_UNAVAILABLE'
      && err.details.ok === 1
      && err.details.errors === 2
      && err.details.quorum === 2
  );
  assert.equal(nodes[2].held.has(key), false, '部分成功的节点锁必须被回滚');
});

test('Redlock：多数派可达但锁被占用（1 成功 2 占用）按锁占用返回 false 而非不可用', async () => {
  const nodes = createFakeNodes(3);
  nodes[1].held.set('lock:sf:trips:7', 'other-token');
  nodes[2].held.set('lock:sf:trips:7', 'other-token');
  const redlock = createRedlock({ nodes });

  const acquired = await redlock.acquireLock('lock:sf:trips:7', 'tok-4', 4000);
  assert.equal(acquired, false);
  assert.equal(nodes[0].held.has('lock:sf:trips:7'), false, '节点 0 上刚写入的锁要回滚');
  assert.equal(nodes[1].held.get('lock:sf:trips:7'), 'other-token');
  assert.equal(nodes[2].held.get('lock:sf:trips:7'), 'other-token');
});

test('Redlock：拿到多数派但有效期耗尽时返回 false 并回滚', async () => {
  const nodes = createFakeNodes(3);
  let calls = 0;
  const now = () => {
    calls += 1;
    return calls === 1 ? 0 : 1000;
  };
  const redlock = createRedlock({ nodes, now, clockDriftFactor: 0.01 });
  const key = 'lock:sf:trips:7';

  const acquired = await redlock.acquireLock(key, 'tok-5', 1000);
  assert.equal(acquired, false);
  assert.equal(nodes.every((n) => n.held.has(key) === false), true);
});

test('createRedlockLockClient 要求至少 3 个独立节点 URL', () => {
  const { createRedlockLockClient } = require('../mysql-api/lib/redlock');
  assert.throws(
    () => createRedlockLockClient({ urls: ['redis://127.0.0.1:6393', 'redis://127.0.0.1:6394'] }),
    /至少 3 个独立 Redis 节点/
  );
});
