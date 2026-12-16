import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate } from 'k6/metrics';

// 长时间持续压测：固定 VU 数量、循环请求同一个热 key（route_id=7&date=2026-12-20&limit=20）。
// 目标地址通过 K6_TARGETS 传入（逗号分隔，多实例时按 VU 轮转分配）。
const TARGETS = (__ENV.K6_TARGETS || 'http://127.0.0.1:3021').split(',').map((s) => s.trim()).filter(Boolean);
const DURATION = __ENV.LOAD_DURATION || '90s';
const VUS = Number(__ENV.LOAD_VUS || 50);
const PATH = __ENV.K6_PATH || '/api/trips?route_id=7&date=2026-12-20&limit=20';
const EXPECTED_ROWS = Number(__ENV.K6_EXPECTED_ROWS || 20);

export const options = {
  scenarios: {
    hot_key: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
      gracefulStop: '10s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

const cacheHit = new Counter('x_cache_hit');
const cacheMiss = new Counter('x_cache_miss');
const cacheCoalesced = new Counter('x_cache_coalesced');
const cacheLockWait = new Counter('x_cache_lock_wait');
const cacheOther = new Counter('x_cache_other');
const badResponse = new Counter('trips_bad_response');
const okRate = new Rate('trips_ok');

export default function () {
  const base = TARGETS[(__VU - 1) % TARGETS.length];
  const res = http.get(base + PATH, { tags: { name: 'hot_trips' }, timeout: '15s' });
  const raw = res.headers['x-cache'] || res.headers['X-Cache'] || '(none)';
  const xc = String(raw).toUpperCase();
  if (xc === 'HIT') cacheHit.add(1);
  else if (xc === 'MISS') cacheMiss.add(1);
  else if (xc === 'COALESCED') cacheCoalesced.add(1);
  else if (xc === 'LOCK_WAIT') cacheLockWait.add(1);
  else cacheOther.add(1);

  let dataOk = false;
  try {
    const body = res.json();
    dataOk = res.status === 200
      && body && body.ok === true
      && Array.isArray(body.data)
      && body.data.length === EXPECTED_ROWS
      && body.meta && body.meta.count === EXPECTED_ROWS;
  } catch (_) {
    dataOk = false;
  }
  if (!dataOk) badResponse.add(1);
  okRate.add(dataOk);

  check(res, {
    'HTTP 200 且 20 条班次': () => dataOk,
  });
}
