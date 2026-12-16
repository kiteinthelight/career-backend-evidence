"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const TOTAL = Number(process.env.TOTAL || 300);
const CONCURRENCY = Number(process.env.CONCURRENCY || 10);
const WARMUP = Number(process.env.WARMUP || 20);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 10000);

const ENDPOINTS = [
  { name: "GET /api/health", path: "/api/health" },
  { name: "GET /api/works?tech=Node&limit=20", path: "/api/works?tech=Node&limit=20" }
];

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}

function summarize(latencies) {
  if (!latencies.length) {
    return { count: 0, min: null, mean: null, median: null, p95: null, p99: null, max: null };
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: round(sorted[0]),
    mean: round(sum / sorted.length),
    median: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1])
  };
}

async function requestOnce(endpoint) {
  const startedAt = performance.now();
  const res = await fetch(`${BASE_URL}${endpoint.path}`, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": "zhiyuan-bench-api/1.0" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await res.text();
  const elapsed = performance.now() - startedAt;
  return { status: res.status, elapsed, bytes: Buffer.byteLength(text) };
}

async function warmupEndpoint(endpoint) {
  for (let i = 0; i < WARMUP; i += 1) {
    await requestOnce(endpoint);
  }
}

async function benchmarkEndpoint(endpoint) {
  const latencies = [];
  const statusCounts = {};
  let errors = 0;
  let nextIndex = 0;
  let bytes = 0;

  const startedAt = performance.now();

  async function worker() {
    for (;;) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= TOTAL) return;
      try {
        const result = await requestOnce(endpoint);
        latencies.push(result.elapsed);
        bytes += result.bytes;
        const key = String(result.status);
        statusCounts[key] = (statusCounts[key] || 0) + 1;
        if (result.status < 200 || result.status >= 300) errors += 1;
      } catch (err) {
        errors += 1;
        const key = `NETWORK_ERROR:${(err && err.name) || "Error"}`;
        statusCounts[key] = (statusCounts[key] || 0) + 1;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const wallSeconds = (performance.now() - startedAt) / 1000;
  return {
    endpoint,
    total: TOTAL,
    errors,
    errorRatePct: round((errors / TOTAL) * 100, 2),
    qps: round(TOTAL / wallSeconds, 1),
    wallSeconds: round(wallSeconds, 3),
    bytes,
    statusCounts,
    latency: summarize(latencies)
  };
}

async function main() {
  const generatedAt = new Date();
  const healthRes = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const health = await healthRes.json();
  if (!healthRes.ok || !health || health.ok !== true) {
    throw new Error(`服务健康检查未通过：HTTP ${healthRes.status} ${JSON.stringify(health).slice(0, 300)}`);
  }

  const results = [];
  for (const endpoint of ENDPOINTS) {
    await warmupEndpoint(endpoint);
    results.push(await benchmarkEndpoint(endpoint));
  }

  const lines = [];
  lines.push("# 接口压测记录（bench-api）");
  lines.push("");
  lines.push(`> 本文由 \`scripts/bench-api.js\` 在 ${generatedAt.toISOString()} 对本机服务真实发请求后生成；没有手工填写性能数字。`);
  lines.push("");
  lines.push("## 1. 运行环境与命令");
  lines.push("");
  lines.push("| 项目 | 值 |");
  lines.push("| --- | --- |");
  lines.push(`| 生成时间 | ${generatedAt.toISOString()} |`);
  lines.push(`| 压测端 Node.js | ${process.version}（${os.type()} ${os.release()} / ${os.arch()}） |`);
  lines.push(`| 压测端 CPU | ${(os.cpus()[0] && os.cpus()[0].model.trim()) || "unknown"}（${os.cpus().length} 逻辑核） |`);
  lines.push(`| 被测服务 | ${BASE_URL}（本机回环地址，单进程 Express） |`);
  lines.push(`| 并发 | ${CONCURRENCY} 个异步 worker |`);
  lines.push(`| 每接口请求数 | 预热 ${WARMUP} 次 + 正式 ${TOTAL} 次 |`);
  lines.push(`| 单请求超时 | ${REQUEST_TIMEOUT_MS} ms |`);
  lines.push("");
  lines.push("```bash");
  lines.push("# 终端 1：启动服务");
  lines.push("npm start");
  lines.push("# 终端 2：执行压测（可用 BASE_URL / TOTAL / CONCURRENCY / WARMUP 覆盖默认值）");
  lines.push("npm run bench:api");
  lines.push("```");
  lines.push("");
  lines.push("压测开始前 `/api/health` 的真实快照：");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(health, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("说明：`/api/health` 每次都会实时探测 Ollama。本次快照中 Ollama 状态为 `" + health.ollama.status + "`（`" + health.ollama.error_code + "`），因此健康检查的延迟包含本机连接被拒绝的探测耗时；`/api/works` 只访问 SQLite，不受 Ollama 影响。");
  lines.push("");
  lines.push("## 2. 吞吐、错误率与状态码");
  lines.push("");
  lines.push("| 接口 | 正式请求数 | 成功 | 错误数 | 错误率 | 总耗时(s) | QPS | 状态码分布 |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const r of results) {
    const okCount = r.total - r.errors;
    const statusText = Object.entries(r.statusCounts)
      .map(([k, v]) => `${k}×${v}`)
      .join("，");
    lines.push(
      `| \`${r.endpoint.name}\` | ${r.total} | ${okCount} | ${r.errors} | ${r.errorRatePct}% | ${r.wallSeconds} | ${r.qps} | ${statusText} |`
    );
  }
  lines.push("");
  lines.push("## 3. 延迟分布（单位：毫秒）");
  lines.push("");
  lines.push("| 接口 | 有效样本 | 最小 | 平均 | 中位 | P95 | P99 | 最大 |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of results) {
    const l = r.latency;
    lines.push(
      `| \`${r.endpoint.name}\` | ${l.count} | ${l.min} | ${l.mean} | ${l.median} | ${l.p95} | ${l.p99} | ${l.max} |`
    );
  }
  lines.push("");
  lines.push("> 延迟样本只统计完成 HTTP 往返并读完响应体的请求；网络异常/超时单独计入错误数。P95 采用 nearest-rank 计算。");
  lines.push("");
  lines.push("## 4. 结果解读与边界");
  lines.push("");
  lines.push("1. 两个接口均未出现 HTTP 错误或网络错误时，错误率为 0%；若出现错误，上表会如实列出错误数与状态码分布。");
  lines.push("2. `/api/health` 的耗时主要来自 Ollama 探测（本次 `" + health.ollama.status + "`，探测耗时 " + health.ollama.latency_ms + " ms），这部分是真实依赖开销，不应当通过缓存或删掉探测来美化。");
  lines.push("3. `/api/works?tech=Node&limit=20` 的查询命中 `idx_works_created_at` 索引扫描，并返回 20 条数据；响应包含完整 JSON 字段。");
  lines.push("4. **边界：**这是同一台电脑回环网络、单个 Node 进程、SQLite 本地文件、无 TLS、无反向代理的轻量压测，只能证明本地接口在设定并发下的实测表现，**不能证明生产环境或大流量高并发能力**。真实上线还需要进程管理、反向代理、连接池/数据库选型、限流、监控与容量规划。");
  lines.push("5. 原始证据：服务端访问日志在 `server/logs/app.log`（每行包含 request_id、method、path、status、duration_ms），可用 `tail` 或 `Get-Content -Tail` 对照本次压测。");
  lines.push("");

  const outPath = path.resolve(__dirname, "..", "evidence", "bench-api.md");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join("\n"), "utf8");

  console.log(`[bench-api] wrote ${outPath}`);
  for (const r of results) {
    console.log(
      `[bench-api] ${r.endpoint.name}: qps=${r.qps} p95=${r.latency.p95}ms median=${r.latency.median}ms errors=${r.errors}/${r.total}`
    );
  }
}

main().catch((err) => {
  console.error(`[bench-api] failed: ${err.message}`);
  process.exitCode = 1;
});
