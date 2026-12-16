'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSingleFlight } = require('../mysql-api/cache');
const { normalizeMysqlError } = require('../mysql-api/lib/errors');

test('single-flight coalesces concurrent loads for the same key', async () => {
  const sf = createSingleFlight();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const loader = async () => {
    calls += 1;
    await gate;
    return { value: 42 };
  };

  const p1 = sf.run('trips:7:2026-12-20:20', loader);
  const p2 = sf.run('trips:7:2026-12-20:20', loader);
  const p3 = sf.run('trips:7:2026-12-20:20', loader);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all([p1, p2, p3]);

  assert.equal(calls, 1);
  assert.equal(results[0].shared, false);
  assert.equal(results[1].shared, true);
  assert.equal(results[2].shared, true);
  assert.deepEqual(results[1].value, { value: 42 });
  assert.equal(sf.pending, 0);
});

test('single-flight keeps different keys independent and allows retry after failure', async () => {
  const sf = createSingleFlight();
  let calls = 0;
  const first = sf.run('k1', async () => {
    calls += 1;
    throw new Error('boom');
  });
  const second = sf.run('k2', async () => {
    calls += 1;
    return 'other';
  });
  await assert.rejects(first, /boom/);
  assert.equal((await second).value, 'other');
  const retry = await sf.run('k1', async () => {
    calls += 1;
    return 'recovered';
  });
  assert.equal(retry.shared, false);
  assert.equal(retry.value, 'recovered');
  assert.equal(calls, 3);
  assert.equal(sf.pending, 0);
});

test('normalizeMysqlError maps query timeout to HTTP 504 MYSQL_TIMEOUT', () => {
  const driverErr = Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
  const mapped = normalizeMysqlError(driverErr, 800);
  assert.equal(mapped.status, 504);
  assert.equal(mapped.code, 'MYSQL_TIMEOUT');
  assert.equal(mapped.details.timeout_ms, 800);
  assert.equal(mapped.details.driver_code, 'PROTOCOL_SEQUENCE_TIMEOUT');
  assert.match(mapped.message, /800 ms/);

  const connectErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.equal(normalizeMysqlError(connectErr, 1500).status, 504);
});

test('normalizeMysqlError maps connection failures to HTTP 503 and preserves app errors', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const mapped = normalizeMysqlError(refused, 800);
  assert.equal(mapped.status, 503);
  assert.equal(mapped.code, 'MYSQL_UNAVAILABLE');
  assert.equal(mapped.details.driver_code, 'ECONNREFUSED');

  const appErr = Object.assign(new Error('seats'), { status: 409, code: 'SEAT_TAKEN' });
  assert.equal(normalizeMysqlError(appErr, 800), appErr);
});
