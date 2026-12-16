'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, digits = 2) => (value == null ? null : Number(Number(value).toFixed(digits)));

async function waitForHttp(url, { timeoutMs = 20000, predicate = null } = {}) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (!predicate || predicate(res)) return res;
      lastErr = new Error(`HTTP ${res.status}`);
      try { await res.body?.cancel(); } catch (_) { /* ignore */ }
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  throw new Error(`等待 ${url} 超时：${lastErr && lastErr.message}`);
}

/**
 * 在当前工作区拉起一个临时 Node API 进程（连接宿主机映射端口 3307/6380），
 * 用于在不动运行中容器的前提下做“关闭/开启保护”的对照实验。
 */
function startApi({ port, env = {}, tag = 'api' }) {
  const logDir = path.join(ROOT, '.workbuddy', 'tmp', 'exp-logs', `${tag}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'app.log');
  const stdioFile = path.join(logDir, 'stdio.log');
  const stream = fs.createWriteStream(stdioFile, { flags: 'a' });
  const childEnv = {
    ...process.env,
    API_PORT: String(port),
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: '3307',
    MYSQL_USER: 'zhanglv',
    MYSQL_PASSWORD: 'zhanglv_pass', // 仅本地演示默认口令
    MYSQL_DATABASE: 'zhanglv',
    MYSQL_ROOT_PASSWORD: 'root_pass_change_me',
    REDIS_URL: 'redis://127.0.0.1:6380',
    CACHE_TTL_SECONDS: '60',
    MYSQL_QUERY_TIMEOUT_MS: '3000',
    MYSQL_CONNECT_TIMEOUT_MS: '2000',
    MYSQL_API_LOG_DIR: logDir,
    ...env,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'mysql-api', 'server.js')], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => stream.write(d));
  child.stderr.on('data', (d) => stream.write(d));
  return { child, logDir, logFile, stdioFile, port };
}

function stopApi(proc) {
  return new Promise((resolve) => {
    if (!proc || !proc.child || proc.child.exitCode !== null) return resolve();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { proc.child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      finish();
    }, 4000);
    proc.child.once('exit', finish);
    try { proc.child.kill('SIGTERM'); } catch (_) { finish(); }
  });
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (_) {
    return [];
  }
}

// nearest-rank 分位数：对 n 个已排序样本，取第 ceil(p/100 * n) 个
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarize(values) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return { n: 0, min: null, median: null, p95: null, max: null, mean: null };
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: round(s[0]),
    median: round(percentile(s, 50)),
    p95: round(percentile(s, 95)),
    max: round(s[s.length - 1]),
    mean: round(sum / s.length),
  };
}

function mysqlConfig(overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 3307,
    user: process.env.MYSQL_USER || 'zhanglv',
    password: process.env.MYSQL_PASSWORD || 'zhanglv_pass', // 仅本地演示默认口令
    database: process.env.MYSQL_DATABASE || 'zhanglv',
    ...overrides,
  };
}

module.exports = {
  ROOT,
  sleep,
  round,
  waitForHttp,
  startApi,
  stopApi,
  readJsonl,
  percentile,
  summarize,
  mysqlConfig,
};
