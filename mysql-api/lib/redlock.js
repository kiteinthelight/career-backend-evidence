'use strict';

const { createClient } = require('redis');
const { RELEASE_LOCK_LUA } = require('./singleflight-lock');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function maskUrl(url) {
  return String(url).replace(/\/\/[^@/]*@/, '//***@');
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} 超过 ${ms} ms 未响应`);
      err.code = 'REDLOCK_NODE_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Redlock 算法核心（可注入节点与时钟，便于单测）：
 *   - N 个彼此独立的 Redis 主节点，多数派 quorum = floor(N/2)+1；
 *   - 依次/并发向所有节点 SET key token NX PX ttlMs，成功数 >= quorum 且
 *     有效时间 = ttlMs - 耗时 - 时钟漂移余量 > 0 才算拿到锁；
 *   - 未达多数派时回滚已写入的部分锁，避免残留；
 *   - 失败分为两类：多数派可达但锁被占用 -> 返回 false（上层继续等待/重试）；
 *     可达节点不足多数派 -> 抛 REDIS_UNAVAILABLE（上层降级，不傻等）。
 *
 * node 接口：trySet(key, token, ttlMs) -> boolean；release(key, token) -> boolean
 */
function createRedlock({
  nodes,
  quorum,
  now = Date.now,
  clockDriftFactor = 0.01,
}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error('Redlock 至少需要 1 个节点');
  }
  const n = nodes.length;
  const q = quorum === undefined ? Math.floor(n / 2) + 1 : quorum;
  if (!Number.isInteger(q) || q < 1 || q > n) {
    throw new Error(`Redlock quorum 非法：${q}（节点数 ${n}）`);
  }

  async function releaseAll(key, token) {
    const results = await Promise.all(nodes.map((node) => (
      Promise.resolve()
        .then(() => node.release(key, token))
        .then((removed) => removed === true)
        .catch(() => false)
    )));
    return results.some(Boolean);
  }

  return {
    nodeCount: n,
    quorum: q,
    async acquireLock(key, token, ttlMs) {
      const started = now();
      const outcomes = await Promise.all(nodes.map(async (node) => {
        try {
          const ok = await node.trySet(key, token, ttlMs);
          return ok ? 'ok' : 'busy';
        } catch (_) {
          return 'error';
        }
      }));
      const okCount = outcomes.filter((o) => o === 'ok').length;
      const busyCount = outcomes.filter((o) => o === 'busy').length;
      const errorCount = outcomes.filter((o) => o === 'error').length;
      const elapsed = Math.max(0, now() - started);
      const validity = ttlMs - elapsed - Math.floor(ttlMs * clockDriftFactor);

      if (okCount >= q && validity > 0) return true;

      // 未形成有效持有：清理已经写入的节点，避免“半个锁”残留到 TTL
      if (okCount > 0) await releaseAll(key, token);

      if (okCount >= q && validity <= 0) return false; // 拿到多数派但剩余有效期不足，交给上层重试
      if (okCount + busyCount >= q) return false; // 多数派节点可达，锁被其他持有者占用

      const err = new Error(`Redlock 未获得多数派响应（成功 ${okCount} / 被占用 ${busyCount} / 错误 ${errorCount}，需 ${q}/${n}）`);
      err.code = 'REDIS_UNAVAILABLE';
      err.details = { ok: okCount, busy: busyCount, errors: errorCount, quorum: q, nodes: n };
      throw err;
    },
    async releaseLock(key, token) {
      return releaseAll(key, token);
    },
  };
}

/**
 * 真实 Redis 节点适配器：每个节点一个独立连接（disableOfflineQueue=true，
 * 节点宕机时命令快速失败而不是排队等待；每次操作用 attemptTimeoutMs 兜底）。
 */
function createRedisRedlockNodes({ urls, logger, attemptTimeoutMs = 300, connectTimeoutMs = 1500 }) {
  const nodes = urls.map((url) => {
    const client = createClient({
      url,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: connectTimeoutMs,
        reconnectStrategy: (retries) => (retries > 2 ? false : Math.min(200 * (retries + 1), 500)),
      },
    });
    client.on('error', (err) => {
      if (logger) logger.warn('redlock_node_error', { url: maskUrl(url), message: err.message });
    });
    return {
      url,
      async connect() {
        await client.connect();
      },
      async trySet(key, token, ttlMs) {
        const reply = await withTimeout(
          client.set(key, token, { NX: true, PX: ttlMs }),
          attemptTimeoutMs,
          `Redlock 节点 ${maskUrl(url)} SET`
        );
        return reply === 'OK';
      },
      async release(key, token) {
        try {
          const removed = await withTimeout(
            client.eval(RELEASE_LOCK_LUA, { keys: [key], arguments: [token] }),
            attemptTimeoutMs,
            `Redlock 节点 ${maskUrl(url)} 释放`
          );
          return Number(removed) === 1;
        } catch (_) {
          return false;
        }
      },
      async quit() {
        try { await client.quit(); } catch (_) { /* ignore */ }
      },
    };
  });

  return {
    nodes,
    async connect() {
      await Promise.all(nodes.map(async (node) => {
        try {
          await node.connect();
        } catch (err) {
          if (logger) logger.warn('redlock_connect_failed', { url: maskUrl(node.url), message: err.message });
        }
      }));
    },
    async quit() {
      await Promise.all(nodes.map((node) => node.quit()));
    },
  };
}

/**
 * 供 server.js 使用的 Redlock 锁客户端：接口与 cache.js 的
 * acquireLock(lockKey, token, ttlMs) / releaseLock(lockKey, token) 一致，
 * 因此 runWithRedisLock 可以无感知切换后端。
 */
function createRedlockLockClient({
  urls,
  logger,
  attemptTimeoutMs = 300,
  clockDriftFactor = 0.01,
}) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
  if (list.length < 3) {
    throw new Error(`CACHE_LOCK_BACKEND=redlock 需要至少 3 个独立 Redis 节点（CACHE_REDLOCK_URLS），当前 ${list.length} 个`);
  }
  const cluster = createRedisRedlockNodes({ urls: list, logger, attemptTimeoutMs });
  const redlock = createRedlock({ nodes: cluster.nodes, clockDriftFactor });
  return {
    backend: 'redlock',
    nodeCount: list.length,
    quorum: redlock.quorum,
    connect: () => cluster.connect(),
    acquireLock: (key, token, ttlMs) => redlock.acquireLock(key, token, ttlMs),
    releaseLock: (key, token) => redlock.releaseLock(key, token),
    quit: () => cluster.quit(),
  };
}

module.exports = {
  createRedlock,
  createRedisRedlockNodes,
  createRedlockLockClient,
  withTimeout,
};
