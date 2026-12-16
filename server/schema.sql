-- 纸鸢作品集后端 SQLite 表结构
-- 所有时间字段使用 ISO 8601 UTC 字符串（例如 2026-12-15T09:00:00.000Z），便于字典序排序。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS works (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  summary       TEXT    NOT NULL,
  tech_stack    TEXT    NOT NULL,
  repo_url      TEXT,
  demo_url      TEXT,
  evidence_type TEXT    NOT NULL DEFAULT 'demo_seed',
  created_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT    NOT NULL UNIQUE,
  title        TEXT    NOT NULL,
  summary      TEXT    NOT NULL,
  content_path TEXT,
  tags         TEXT    NOT NULL DEFAULT '',
  published_at TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS debug_logs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id     TEXT    NOT NULL UNIQUE,
  model          TEXT    NOT NULL,
  prompt_excerpt TEXT    NOT NULL,
  status         TEXT    NOT NULL,
  latency_ms     INTEGER NOT NULL DEFAULT 0,
  error_message  TEXT,
  created_at     TEXT    NOT NULL
);

-- 岗位证据重点：排序字段索引
CREATE INDEX IF NOT EXISTS idx_works_created_at ON works (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_published_at ON posts (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_debug_logs_created_at ON debug_logs (created_at DESC);
