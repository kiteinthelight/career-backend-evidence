'use strict';

/**
 * MySQL/Redis 业务后端验收：对已启动的 http://127.0.0.1:3001 真实请求
 * 运行：npm run verify:mysql
 * 产出：evidence/verification-mysql.md
 */

const fs = require('fs');
const path = require('path');

const BASE = process.env.API_BASE || 'http://127.0.0.1:3001';
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} :: ${detail}`);
}

async function req(method, urlPath, body, extraHeaders = {}) {
  const started = process.hrtime.bigint();
  const res = await fetch(BASE + urlPath, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    json,
    text,
    ms: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(1)),
  };
}

async function main() {
  const generatedAt = new Date().toISOString();

  // 1 health
  const health = await req('GET', '/api/health');
  record(
    'GET /api/health 返回 200，db/redis 正常且 Ollama 可达',
    health.status === 200 && health.json && health.json.db.status === 'ok' && health.json.redis.status === 'ok' && health.json.ollama.reachable === true,
    `HTTP ${health.status}, status=${health.json && health.json.status}, mysql=${health.json && health.json.db.version}, trips=${health.json && health.json.db.counts && health.json.db.counts.trips}, redis=${health.json && health.json.redis.status}, ollama=${health.json && health.json.ollama.status} models=${health.json && health.json.ollama.models && health.json.ollama.models.join('/')}`
  );

  // 2 routes
  const routes = await req('GET', '/api/routes?limit=5');
  record(
    'GET /api/routes?limit=5 返回 5 条线路',
    routes.status === 200 && routes.json && routes.json.data.length === 5,
    `HTTP ${routes.status}, count=${routes.json && routes.json.data.length}, first=${routes.json && routes.json.data[0] && routes.json.data[0].name}`
  );

  // 3 trips + cache
  await req('GET', '/api/trips?route_id=7&date=2026-12-20&limit=20&nocache=1');
  const trips1 = await req('GET', '/api/trips?route_id=7&date=2026-12-20&limit=20');
  const tripsSorted = trips1.json && trips1.json.data.every((t, i, arr) => i === 0 || arr[i - 1].depart_at <= t.depart_at);
  record(
    'GET /api/trips 返回 20 条并按 depart_at 升序',
    trips1.status === 200 && trips1.json.data.length === 20 && tripsSorted,
    `HTTP ${trips1.status}, count=${trips1.json && trips1.json.data.length}, first=${trips1.json && trips1.json.data[0].depart_at}, last=${trips1.json && trips1.json.data[19].depart_at}, sorted=${tripsSorted}`
  );
  const trips2 = await req('GET', '/api/trips?route_id=7&date=2026-12-20&limit=20');
  record(
    '重复请求命中 Redis 缓存（X-Cache: HIT）',
    trips2.status === 200 && trips2.headers['x-cache'] === 'HIT' && trips2.json && trips2.json.meta.cache === 'hit',
    `HTTP ${trips2.status}, X-Cache=${trips2.headers['x-cache']}, meta.cache=${trips2.json && trips2.json.meta && trips2.json.meta.cache}, elapsed=${trips2.ms}ms`
  );
  const tripsBypass = await req('GET', '/api/trips?route_id=7&date=2026-12-20&limit=20&nocache=1');
  record(
    'nocache=1 强制回源（X-Cache: BYPASS）',
    tripsBypass.status === 200 && tripsBypass.headers['x-cache'] === 'BYPASS',
    `HTTP ${tripsBypass.status}, X-Cache=${tripsBypass.headers['x-cache']}, meta.db_ms=${tripsBypass.json && tripsBypass.json.meta && tripsBypass.json.meta.db_ms}`
  );

  // 4 validation
  const badLimit = await req('GET', '/api/trips?route_id=7&limit=999');
  record(
    'GET /api/trips?limit=999 返回 400 VALIDATION_ERROR',
    badLimit.status === 400 && badLimit.json && badLimit.json.error.code === 'VALIDATION_ERROR',
    `HTTP ${badLimit.status}, code=${badLimit.json && badLimit.json.error && badLimit.json.error.code}, message=${badLimit.json && badLimit.json.error && badLimit.json.error.message}`
  );
  const badRoute = await req('GET', '/api/trips?route_id=abc');
  record(
    'GET /api/trips?route_id=abc 返回 400',
    badRoute.status === 400 && badRoute.json && badRoute.json.error.code === 'VALIDATION_ERROR',
    `HTTP ${badRoute.status}, code=${badRoute.json && badRoute.json.error && badRoute.json.error.code}`
  );
  const notFound = await req('GET', '/api/not-exist');
  record(
    '未知 API 返回 JSON 404',
    notFound.status === 404 && notFound.json && notFound.json.error.code === 'NOT_FOUND',
    `HTTP ${notFound.status}, code=${notFound.json && notFound.json.error && notFound.json.error.code}`
  );

  // 5 reservations: valid + duplicate seat + invalid user
  let created = null;
  let usedSeat = null;
  for (let seat = 30; seat <= 44 && !created; seat += 1) {
    const r = await req('POST', '/api/reservations', { user_id: 3, trip_id: 29041, seat_no: seat });
    if (r.status === 201) { created = r; usedSeat = seat; }
    else if (r.json && r.json.error && r.json.error.code !== 'SEAT_TAKEN') break;
  }
  record(
    'POST /api/reservations 成功创建预约（事务 + 占座）',
    Boolean(created) && created.status === 201 && created.json.ok === true,
    created ? `HTTP ${created.status}, reservation_id=${created.json.data.id}, trip_id=${created.json.data.trip_id}, seat_no=${created.json.data.seat_no}, status=${created.json.data.status}` : '没有可用测试座位（可能已占满）'
  );
  let dup = null;
  if (created) {
    dup = await req('POST', '/api/reservations', { user_id: 3, trip_id: 29041, seat_no: created.json.data.seat_no });
    record(
      '重复座位返回 409 SEAT_TAKEN 且服务不崩溃',
      dup.status === 409 && dup.json && dup.json.error.code === 'SEAT_TAKEN',
      `HTTP ${dup.status}, code=${dup.json && dup.json.error && dup.json.error.code}`
    );
  }
  const badUser = await req('POST', '/api/reservations', { user_id: 999999, trip_id: 29041, seat_no: 45 });
  record(
    '不存在的用户返回 404/409 结构化错误（外键约束生效）',
    [404, 409].includes(badUser.status) && badUser.json && badUser.json.ok === false,
    `HTTP ${badUser.status}, code=${badUser.json && badUser.json.error && badUser.json.error.code}`
  );

  // 6 assistant (real Ollama)
  const badRouteTip = await req('POST', '/api/assistant/tip', { route_id: 999999, date: '2026-12-20' });
  record(
    'POST /api/assistant/tip 不存在的线路返回 404 ROUTE_NOT_FOUND',
    badRouteTip.status === 404 && badRouteTip.json && badRouteTip.json.error.code === 'ROUTE_NOT_FOUND',
    `HTTP ${badRouteTip.status}, code=${badRouteTip.json && badRouteTip.json.error && badRouteTip.json.error.code}`
  );
  const tip = await req('POST', '/api/assistant/tip', { route_id: 7, date: '2026-12-20', question: '早上第一节课在博文楼，几点出门？' });
  const tipOk = tip.status === 200 && tip.json && tip.json.ok === true && typeof tip.json.answer === 'string' && tip.json.answer.length > 0 && tip.json.fallback === null;
  record(
    'POST /api/assistant/tip 真实调用本机 Ollama 并返回回答',
    tipOk,
    tipOk
      ? `HTTP 200, model=${tip.json.model}, latency_ms=${tip.json.latency_ms}, answer="${tip.json.answer.replace(/\s+/g, ' ').slice(0, 80)}", next_trips=${tip.json.context.next_trips.length}`
      : `HTTP ${tip.status}, body=${tip.text.slice(0, 200)}`
  );

  // 7 still alive
  const alive = await req('GET', '/api/health');
  record(
    '异常请求后服务仍存活（/api/health 仍为 200）',
    alive.status === 200 && alive.json && alive.json.db.status === 'ok',
    `HTTP ${alive.status}, status=${alive.json && alive.json.status}`
  );

  const passed = results.filter((r) => r.pass).length;
  const lines = [];
  lines.push('# MySQL 8 + Redis 7 业务后端验收记录（verification-mysql）');
  lines.push('');
  lines.push(`> 由 \`scripts/verify-mysql.js\` 在 ${generatedAt} 对 \`${BASE}\` 真实请求生成。`);
  lines.push('');
  lines.push(`- 总计：${results.length} 项；通过：${passed} 项；失败：${results.length - passed} 项。`);
  lines.push(`- 服务：\`zhanglv-backend\` v2.0.0（容器 \`zhanglv-api\`，MySQL 8.0 + Redis 7 + 本机 Ollama）`);
  lines.push('');
  lines.push('| # | 检查项 | 结果 | 实测详情 |');
  lines.push('| ---: | --- | --- | --- |');
  results.forEach((r, i) => {
    lines.push(`| ${i + 1} | ${r.name} | ${r.pass ? '通过' : '失败'} | ${r.detail.replace(/\|/g, '\\|')} |`);
  });
  lines.push('');
  lines.push('## 关键响应摘录');
  lines.push('');
  lines.push('### `/api/health`');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify({ ...health.json, ollama: { ...health.json.ollama, models: health.json.ollama.models } }, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('### `GET /api/trips?route_id=7&date=2026-12-20&limit=3`（示例）');
  lines.push('');
  const sample = await req('GET', '/api/trips?route_id=7&date=2026-12-20&limit=3');
  lines.push('```json');
  lines.push(JSON.stringify(sample.json, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('### `POST /api/assistant/tip`（真实 Ollama 响应）');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(tip.json, null, 2));
  lines.push('```');
  lines.push('');

  const outPath = path.resolve(__dirname, '..', 'evidence', 'verification-mysql.md');
  fs.writeFileSync(outPath, lines.join('\n'));
  console.log(`[verify:mysql] wrote ${outPath} (${passed}/${results.length} passed)`);
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[verify:mysql] failed:', err);
  process.exit(1);
});
