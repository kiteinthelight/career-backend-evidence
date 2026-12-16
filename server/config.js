"use strict";

const path = require("path");
const dotenv = require("dotenv");

const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "null"
].join(",");

function toInt(value, fallback, options = {}) {
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = options;
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) return fallback;
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < min || num > max) return fallback;
  return num;
}

function toList(value, fallback) {
  const raw = value === undefined || value === null ? fallback : value;
  return String(raw)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveFromRoot(input, fallback) {
  const value = input === undefined || input === null || input === "" ? fallback : String(input);
  if (value === ":memory:") return value;
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

function loadConfig(env = process.env) {
  const allowedOrigins = toList(env.ALLOWED_ORIGIN, DEFAULT_ALLOWED_ORIGINS);
  if (!allowedOrigins.length) allowedOrigins.push(...toList(DEFAULT_ALLOWED_ORIGINS, ""));

  return {
    root: ROOT,
    nodeEnv: env.NODE_ENV || "development",
    port: toInt(env.PORT, 3000, { min: 0, max: 65535 }),
    dbPath: resolveFromRoot(env.DB_PATH, "server/data/portfolio.sqlite"),
    logDir: resolveFromRoot(env.LOG_DIR, "server/logs"),
    ollamaHost: String(env.OLLAMA_HOST || "http://127.0.0.1:11434").trim().replace(/\/+$/, ""),
    ollamaModel: String(env.OLLAMA_MODEL || "llava").trim() || "llava",
    ollamaTimeoutMs: toInt(env.OLLAMA_TIMEOUT_MS, 5000, { min: 100, max: 60000 }),
    ollamaHealthTimeoutMs: toInt(env.OLLAMA_HEALTH_TIMEOUT_MS, 1200, { min: 100, max: 10000 }),
    allowedOrigins,
    bodyLimit: env.BODY_LIMIT || "4mb"
  };
}

module.exports = { ROOT, loadConfig, toInt, toList, resolveFromRoot };
