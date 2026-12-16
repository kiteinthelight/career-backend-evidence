'use strict';

/**
 * 生成“漳州小绿行”后端演示数据（合成数据，非真实运营数据）。
 * 用法：node mysql-api/scripts/seed.js
 * 环境变量：MYSQL_HOST/MYSQL_PORT/MYSQL_USER/MYSQL_PASSWORD/MYSQL_DATABASE
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { loadConfig } = require('../config');
const { createPool } = require('../db');

const cfg = loadConfig();
const TOTAL_DAYS = 80;
const TRIPS_PER_DAY = 60;
const ROUTE_COUNT = 50;
const START_DATE = '2026-12-16';
const BATCH = 3000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pad(n, len = 2) { return String(n).padStart(len, '0'); }

function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

async function insertBatches(conn, table, columns, rows) {
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    await conn.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ?`, [chunk]);
  }
}

function buildRoutes(rng) {
  const base = [
    ['S01', '江滨校区环线', '江滨校区东门', '江滨校区东门', 'shuttle', 2.8],
    ['S02', '江滨—圆山通勤班车', '江滨校区', '圆山校区', 'commute', 12.5],
    ['S03', '周末校际专线', '江滨校区', '圆山校区', 'weekend', 12.5],
    ['B32', '32路公交', '江滨校区', '漳州火车站', 'city_bus', 15.2],
    ['B07', '7路公交', '圆山校区', '客运中心站', 'city_bus', 11.8],
    ['S04', '圆山校区环线', '圆山校区正门', '圆山校区正门', 'shuttle', 2.1],
    ['S05', '东门—博文楼摆渡', '东门候车点', '博文楼', 'shuttle', 1.4],
    ['C01', '教职工通勤专线A', '市区校区', '圆山校区', 'commute', 13.4],
    ['W01', '周末文旅专线', '江滨校区', '古城北入口', 'weekend', 9.6],
    ['B11', '11路公交', '圆山校区', '万达广场', 'city_bus', 8.3],
  ];
  const kinds = ['shuttle', 'commute', 'weekend', 'city_bus'];
  const rows = [];
  for (let i = 0; i < ROUTE_COUNT; i += 1) {
    if (i < base.length) {
      rows.push([...base[i]]);
    } else {
      const kind = kinds[i % kinds.length];
      const n = i + 1;
      const code = `D${pad(n, 2)}`;
      const names = {
        shuttle: `校园摆渡支线${n}`,
        commute: `通勤班车支线${n}`,
        weekend: `周末专线${n}`,
        city_bus: `城市公交接驳线${n}`,
      };
      rows.push([code, names[kind], `江滨校区${n % 3 === 0 ? '北门' : '东门'}`, `圆山校区${n % 2 === 0 ? '南门' : '正门'}`, kind, Number((3 + rng() * 14).toFixed(2))]);
    }
  }
  return rows;
}

async function main() {
  const t0 = Date.now();
  const schemaSql = fs.readFileSync(path.join(__dirname, '..', 'sql', '01_schema.sql'), 'utf8');

  const adminConn = await mysql.createConnection({
    host: cfg.mysql.host, port: cfg.mysql.port, user: cfg.mysql.user, password: cfg.mysql.password,
    multipleStatements: true, charset: 'utf8mb4',
  });
  await adminConn.query(schemaSql);
  await adminConn.query('USE `' + cfg.mysql.database + '`');
  await adminConn.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of ['reservations', 'crowd_reports', 'trips', 'shuttle_routes', 'users']) {
    await adminConn.query(`TRUNCATE TABLE ${t}`);
  }
  await adminConn.query('SET FOREIGN_KEY_CHECKS = 1');
  await adminConn.end();

  const pool = createPool(cfg.mysql);
  const conn = await pool.getConnection();
  const rng = mulberry32(20261216);

  try {
    // 1) users 500
    const users = [];
    for (let i = 1; i <= 500; i += 1) {
      const role = i === 1 ? 'admin' : (i <= 20 ? 'driver' : 'student');
      users.push([`2026${pad(i, 5)}`, `同学${pad(i, 3)}`, role]);
    }
    await insertBatches(conn, 'users', ['student_no', 'nickname', 'role'], users);

    // 2) shuttle_routes 50
    const routes = buildRoutes(rng);
    await insertBatches(conn, 'shuttle_routes', ['code', 'name', 'origin', 'destination', 'kind', 'distance_km'], routes);

    // 3) trips 50 × 80 × 60 = 240000
    const startMs = Date.UTC(2026, 11, 16, 0, 0, 0);
    const trips = [];
    const tripMeta = []; // { routeId, departMs, capacity, status }
    for (let r = 1; r <= ROUTE_COUNT; r += 1) {
      const capacity = [30, 45, 55][r % 3];
      for (let day = 0; day < TOTAL_DAYS; day += 1) {
        for (let k = 0; k < TRIPS_PER_DAY; k += 1) {
          const minutes = 6 * 60 + 30 + k * 15; // 06:30 ~ 21:15
          const departMs = startMs + day * 86400000 + minutes * 60000;
          const roll = rng();
          const status = roll < 0.02 ? 'cancelled' : (roll < 0.08 ? 'full' : 'scheduled');
          trips.push([r, fmtDateTime(departMs), capacity, status]);
          tripMeta.push({ routeId: r, departMs, capacity, status });
        }
      }
    }
    await insertBatches(conn, 'trips', ['route_id', 'depart_at', 'capacity', 'status'], trips);

    // 4) reservations 20000（去重 (trip_id, seat_no)）
    const used = new Set();
    const reservations = [];
    let attempts = 0;
    while (reservations.length < 20000 && attempts < 200000) {
      attempts += 1;
      const idx = Math.floor(rng() * tripMeta.length);
      const meta = tripMeta[idx];
      if (meta.status !== 'scheduled' || meta.capacity < 10) continue;
      const seat = 1 + Math.floor(rng() * Math.min(meta.capacity, 24));
      const tripId = idx + 1;
      const key = `${tripId}:${seat}`;
      if (used.has(key)) continue;
      used.add(key);
      const userId = 1 + Math.floor(rng() * users.length);
      const createdMs = meta.departMs - Math.floor(rng() * 3 * 86400000);
      reservations.push([userId, tripId, seat, 'booked', fmtDateTime(Math.max(startMs, createdMs))]);
    }
    await insertBatches(conn, 'reservations', ['user_id', 'trip_id', 'seat_no', 'status', 'created_at'], reservations);

    // 5) crowd_reports 20000
    const notes = ['车厢较空', '基本满座', '候车人多', '站台排队', '一路畅通', '高峰满载'];
    const reports = [];
    for (let i = 0; i < 20000; i += 1) {
      const routeId = 1 + Math.floor(rng() * ROUTE_COUNT);
      const userId = rng() < 0.15 ? null : 1 + Math.floor(rng() * users.length);
      const level = 1 + Math.floor(rng() * 5);
      const reportedMs = startMs + Math.floor(rng() * TOTAL_DAYS * 86400000);
      reports.push([routeId, userId, level, notes[Math.floor(rng() * notes.length)], fmtDateTime(reportedMs)]);
    }
    await insertBatches(conn, 'crowd_reports', ['route_id', 'user_id', 'level', 'note', 'reported_at'], reports);

    const [[counts]] = await conn.query(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM shuttle_routes) AS routes,
              (SELECT COUNT(*) FROM trips) AS trips,
              (SELECT COUNT(*) FROM reservations) AS reservations,
              (SELECT COUNT(*) FROM crowd_reports) AS reports`
    );
    console.log(JSON.stringify({
      ok: true,
      generated_at: new Date().toISOString(),
      elapsed_ms: Date.now() - t0,
      counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
      date_range: { start: START_DATE, days: TOTAL_DAYS, trips_per_route_per_day: TRIPS_PER_DAY },
      note: '合成演示数据（非真实运营数据）',
    }, null, 2));
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[seed] failed:', err);
  process.exit(1);
});
