"use strict";

const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../server/config");
const { openDatabase } = require("../server/db");

const BENCH_SCHEMA = `
CREATE TABLE works (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  summary       TEXT    NOT NULL,
  tech_stack    TEXT    NOT NULL,
  repo_url      TEXT,
  demo_url      TEXT,
  evidence_type TEXT    NOT NULL DEFAULT 'synthetic_bench',
  created_at    TEXT    NOT NULL
);
CREATE TABLE posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT    NOT NULL UNIQUE,
  title        TEXT    NOT NULL,
  summary      TEXT    NOT NULL,
  content_path TEXT,
  tags         TEXT    NOT NULL DEFAULT '',
  published_at TEXT    NOT NULL
);
`;

const TECH_POOL = [
  "Node.js",
  "Express",
  "SQLite",
  "Python",
  "FastAPI",
  "C++",
  "微信小程序",
  "React",
  "Docker",
  "Redis"
];

const TAG_POOL = ["后端", "数据库", "Node.js", "Node.js", "Express", "SQLite", "前端", "Docker"];

function removeIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function initTestData(options = {}) {
  const worksCount = options.worksCount || 10000;
  const postsCount = options.postsCount || 2000;
  const dbPath = options.dbPath || path.resolve(loadConfig().root, "server/data/bench-query.sqlite");

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  removeIfExists(dbPath);
  removeIfExists(`${dbPath}-wal`);
  removeIfExists(`${dbPath}-shm`);

  const db = openDatabase(dbPath);
  const startedAt = process.hrtime.bigint();

  try {
    db.exec(BENCH_SCHEMA);
    db.exec("PRAGMA synchronous = OFF;");

    const insertWork = db.prepare(`
      INSERT INTO works (title, summary, tech_stack, repo_url, demo_url, evidence_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertPost = db.prepare(`
      INSERT INTO posts (slug, title, summary, content_path, tags, published_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const seedWorks = db.transaction((count) => {
      for (let i = 0; i < count; i += 1) {
        const tech = TECH_POOL[i % TECH_POOL.length];
        const no = String(i + 1).padStart(5, "0");
        const createdAt = new Date(baseMs - i * 60000 - (i % 11) * 1000).toISOString();
        insertWork.run(
          `Bench Work ${no} · ${tech}`,
          `合成压测数据（非真实项目）：用于 SQLite 索引前后对比，技术栈分组 ${tech}。`,
          tech,
          null,
          null,
          "synthetic_bench",
          createdAt
        );
      }
    });
    seedWorks(worksCount);

    const seedPosts = db.transaction((count) => {
      for (let i = 0; i < count; i += 1) {
        const tag = TAG_POOL[i % TAG_POOL.length];
        const no = String(i + 1).padStart(4, "0");
        const publishedAt = new Date(baseMs - i * 120000 - (i % 13) * 1000).toISOString();
        insertPost.run(
          `bench-post-${no}`,
          `Bench Post ${no} · ${tag}`,
          `合成压测数据（非真实文章）：标签 ${tag}，用于 published_at 索引对比。`,
          null,
          `${tag},synthetic_bench`,
          publishedAt
        );
      }
    });
    seedPosts(postsCount);

    const elapsedMs = Number(((Number(process.hrtime.bigint() - startedAt) / 1e6)).toFixed(1));
    return {
      dbPath,
      driver: db.driver,
      worksCount,
      postsCount,
      initMs: elapsedMs,
      indexes: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all()
    };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const result = initTestData();
  console.log(JSON.stringify({ ok: true, ...result, indexes: result.indexes.map((row) => row.name) }, null, 2));
}

module.exports = { initTestData, BENCH_SCHEMA };
