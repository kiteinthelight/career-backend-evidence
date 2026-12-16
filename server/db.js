"use strict";

const fs = require("fs");
const path = require("path");
const { WORKS, POSTS } = require("./seed-data");
const { escapeLike, redactSensitive } = require("./lib/validation");

const SCHEMA_PATH = path.join(__dirname, "schema.sql");
const SCHEMA_SQL = fs.readFileSync(SCHEMA_PATH, "utf8");

/**
 * SQLite 驱动适配层。
 * 目标环境 Node 20 + better-sqlite3；若本机无法安装原生模块，则退回 Node 22.5+ 内置的 node:sqlite。
 * 两者都通过同一组 exec / prepare / transaction / close 方法暴露，业务代码无需区分。
 */
function wrapBetterSqlite(raw) {
  return {
    driver: "better-sqlite3",
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        all: (...args) => stmt.all(...args),
        get: (...args) => stmt.get(...args),
        run: (...args) => stmt.run(...args)
      };
    },
    transaction(fn) {
      return raw.transaction(fn);
    },
    close() {
      raw.close();
    }
  };
}

function loadNodeSqlite() {
  // 仅抑制 node:sqlite 的 ExperimentalWarning，不影响其他警告。
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(warning, ...args) {
    if (String(warning && warning.message ? warning.message : warning).includes("SQLite is an experimental feature")) return;
    return originalEmitWarning.call(process, warning, ...args);
  };
  try {
    return require("node:sqlite");
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

function wrapNodeSqlite(raw) {
  const plain = (row) => (row ? { ...row } : row);
  return {
    driver: "node:sqlite",
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        all: (...args) => stmt.all(...args).map(plain),
        get: (...args) => plain(stmt.get(...args)),
        run: (...args) => stmt.run(...args)
      };
    },
    transaction(fn) {
      return (...args) => {
        raw.exec("BEGIN");
        try {
          const result = fn(...args);
          raw.exec("COMMIT");
          return result;
        } catch (err) {
          try {
            raw.exec("ROLLBACK");
          } catch (rollbackErr) {
            // ignore rollback failure, rethrow original error
          }
          throw err;
        }
      };
    },
    close() {
      raw.close();
    }
  };
}

function openDatabase(dbPath) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let betterError = null;
  try {
    const Database = require("better-sqlite3");
    const raw = new Database(dbPath);
    raw.pragma("journal_mode = WAL");
    raw.pragma("foreign_keys = ON");
    raw.pragma("busy_timeout = 5000");
    return wrapBetterSqlite(raw);
  } catch (err) {
    betterError = err;
  }

  try {
    const { DatabaseSync } = loadNodeSqlite();
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA journal_mode = WAL;");
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec("PRAGMA busy_timeout = 5000;");
    return wrapNodeSqlite(raw);
  } catch (nodeErr) {
    const reason = `${betterError ? betterError.message : "better-sqlite3 未安装"}；node:sqlite: ${nodeErr.message}`;
    throw new Error(`无法初始化 SQLite：未能加载 better-sqlite3，且 node:sqlite 不可用（需要 Node 22.5+）。原因：${reason}`);
  }
}

function initSchema(db) {
  db.exec(SCHEMA_SQL);
}

function resetSchema(db) {
  db.exec("DROP TABLE IF EXISTS debug_logs; DROP TABLE IF EXISTS posts; DROP TABLE IF EXISTS works;");
  initSchema(db);
}

function ensureDemoSeed(db) {
  const workCount = db.prepare("SELECT COUNT(*) AS n FROM works").get().n;
  const postCount = db.prepare("SELECT COUNT(*) AS n FROM posts").get().n;

  const insertWork = db.prepare(`
    INSERT INTO works (title, summary, tech_stack, repo_url, demo_url, evidence_type, created_at)
    VALUES (@title, @summary, @tech_stack, @repo_url, @demo_url, @evidence_type, @created_at)
  `);
  const insertPost = db.prepare(`
    INSERT INTO posts (slug, title, summary, content_path, tags, published_at)
    VALUES (@slug, @title, @summary, @content_path, @tags, @published_at)
  `);

  const seedWorks = db.transaction((rows) => {
    for (const row of rows) insertWork.run(row);
  });
  const seedPosts = db.transaction((rows) => {
    for (const row of rows) insertPost.run(row);
  });

  let insertedWorks = 0;
  let insertedPosts = 0;
  if (workCount === 0) {
    seedWorks(WORKS);
    insertedWorks = WORKS.length;
  }
  if (postCount === 0) {
    seedPosts(POSTS);
    insertedPosts = POSTS.length;
  }
  return { insertedWorks, insertedPosts, workCount: workCount + insertedWorks, postCount: postCount + insertedPosts };
}

function createRepository(db) {
  const stmts = {
    worksAll: db.prepare(`
      SELECT id, title, summary, tech_stack, repo_url, demo_url, evidence_type, created_at
      FROM works
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `),
    worksByTech: db.prepare(`
      SELECT id, title, summary, tech_stack, repo_url, demo_url, evidence_type, created_at
      FROM works
      WHERE tech_stack LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `),
    postsAll: db.prepare(`
      SELECT id, slug, title, summary, content_path, tags, published_at
      FROM posts
      ORDER BY published_at DESC, id DESC
      LIMIT ?
    `),
    postsByTag: db.prepare(`
      SELECT id, slug, title, summary, content_path, tags, published_at
      FROM posts
      WHERE tags LIKE ? ESCAPE '\\'
      ORDER BY published_at DESC, id DESC
      LIMIT ?
    `),
    insertLog: db.prepare(`
      INSERT INTO debug_logs (request_id, model, prompt_excerpt, status, latency_ms, error_message, created_at)
      VALUES (@request_id, @model, @prompt_excerpt, @status, @latency_ms, @error_message, @created_at)
    `),
    recentLogs: db.prepare(`
      SELECT id, request_id, model, prompt_excerpt, status, latency_ms, error_message, created_at
      FROM debug_logs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `),
    stats: db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM works) AS works,
        (SELECT COUNT(*) FROM posts) AS posts,
        (SELECT COUNT(*) FROM debug_logs) AS debug_logs
    `)
  };

  return {
    driver: db.driver,
    listWorks({ tech = "", limit = 20 } = {}) {
      if (tech) return stmts.worksByTech.all(`%${escapeLike(tech)}%`, limit);
      return stmts.worksAll.all(limit);
    },
    listPosts({ tag = "", limit = 20 } = {}) {
      if (tag) return stmts.postsByTag.all(`%${escapeLike(tag)}%`, limit);
      return stmts.postsAll.all(limit);
    },
    insertDebugLog({ requestId, model, promptExcerpt, status, latencyMs = 0, errorMessage = null, createdAt }) {
      const info = stmts.insertLog.run({
        request_id: requestId,
        model,
        prompt_excerpt: promptExcerpt,
        status,
        latency_ms: Math.max(0, Math.round(Number(latencyMs) || 0)),
        error_message: errorMessage ? redactSensitive(errorMessage).slice(0, 500) : null,
        created_at: createdAt || new Date().toISOString()
      });
      return Number(info.lastInsertRowid);
    },
    listDebugLogs(limit = 20) {
      return stmts.recentLogs.all(limit).map((row) => ({
        ...row,
        prompt_excerpt: redactSensitive(row.prompt_excerpt),
        error_message: row.error_message ? redactSensitive(row.error_message) : null
      }));
    },
    getStats() {
      return stmts.stats.get();
    }
  };
}

module.exports = {
  openDatabase,
  initSchema,
  resetSchema,
  ensureDemoSeed,
  createRepository,
  SCHEMA_SQL
};
