"use strict";

const fs = require("fs");
const path = require("path");

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const OUT = path.resolve(__dirname, "..", "evidence", "verification.md");
const checks = [];
const evidence = {};

const round = (value) => Math.round(value * 10) / 10;

async function timedFetch(url, options) {
  const startedAt = performance.now();
  const res = await fetch(url, options);
  const text = await res.text();
  return { res, text, durationMs: round(performance.now() - startedAt) };
}

function check(name, condition, detail) {
  const passed = Boolean(condition);
  checks.push({ name, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` :: ${detail}` : ""}`);
}

async function jsonRequest(url, options) {
  const { res, text, durationMs } = await timedFetch(url, options);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (err) {
    body = null;
  }
  return { status: res.status, headers: res.headers, body, text, durationMs };
}

async function main() {
  const generatedAt = new Date();

  // 1. health
  const health = await jsonRequest(`${BASE_URL}/api/health`);
  evidence.health = health.body;
  check(
    "GET /api/health 返回 200 且包含 db 与 ollama 状态",
    health.status === 200 && health.body && health.body.db && health.body.ollama && health.body.db.status === "ok",
    `HTTP ${health.status}, overall=${health.body && health.body.status}, db=${health.body && health.body.db && health.body.db.status}, driver=${health.body && health.body.db && health.body.db.driver}, ollama=${health.body && health.body.ollama && health.body.ollama.status}`
  );

  // 2. works filter
  const works = await jsonRequest(`${BASE_URL}/api/works?tech=Node&limit=5`);
  evidence.works = works.body;
  const worksOk =
    works.status === 200 &&
    works.body &&
    works.body.ok === true &&
    Array.isArray(works.body.data) &&
    works.body.data.length > 0 &&
    works.body.data.every((row) => String(row.tech_stack).toLowerCase().includes("node"));
  check("GET /api/works?tech=Node 返回匹配数据", worksOk, `HTTP ${works.status}, count=${works.body && works.body.data && works.body.data.length}`);

  const worksBad = await jsonRequest(`${BASE_URL}/api/works?limit=999`);
  check(
    "GET /api/works?limit=999 返回 400 参数校验错误",
    worksBad.status === 400 && worksBad.body && worksBad.body.error && worksBad.body.error.code === "VALIDATION_ERROR",
    `HTTP ${worksBad.status}, code=${worksBad.body && worksBad.body.error && worksBad.body.error.code}`
  );

  // 3. posts filter
  const tag = encodeURIComponent("后端");
  const posts = await jsonRequest(`${BASE_URL}/api/posts?tag=${tag}&limit=5`);
  evidence.posts = posts.body;
  const postsOk =
    posts.status === 200 &&
    posts.body &&
    posts.body.ok === true &&
    Array.isArray(posts.body.data) &&
    posts.body.data.length > 0 &&
    posts.body.data.every((row) => String(row.tags).includes("后端"));
  check("GET /api/posts?tag=后端 返回匹配文章", postsOk, `HTTP ${posts.status}, count=${posts.body && posts.body.data && posts.body.data.length}, first=${posts.body && posts.body.data && posts.body.data[0] && posts.body.data[0].slug}`);

  // 4. AI debug degrade
  const email = `verify-${Date.now()}@example.com`;
  const phone = "13800138000";
  const debugPrompt = `验收测试：检查首页对齐。联系方式 ${email} / ${phone}`;
  const debug = await jsonRequest(`${BASE_URL}/api/ai/debug`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: debugPrompt, model: "llava" })
  });
  evidence.aiDebug = { status: debug.status, duration_ms: debug.durationMs, body: debug.body };
  const debugStructured =
    (debug.status === 503 || debug.status === 504) &&
    debug.body &&
    debug.body.ok === false &&
    debug.body.error &&
    ["OLLAMA_UNAVAILABLE", "OLLAMA_TIMEOUT"].includes(debug.body.error.code) &&
    debug.body.fallback &&
    debug.body.fallback.mode === "static";
  check(
    "POST /api/ai/debug 在 Ollama 不可用时返回结构化降级且不挂起",
    debugStructured && debug.durationMs < 6500,
    `HTTP ${debug.status}, code=${debug.body && debug.body.error && debug.body.error.code}, duration=${debug.durationMs}ms, request_id=${debug.body && debug.body.request_id}`
  );
  const requestId = debug.body && debug.body.request_id;

  // 5. debug logs redaction
  const logs = await jsonRequest(`${BASE_URL}/api/debug/logs?limit=10`);
  const logRow = logs.body && Array.isArray(logs.body.data) ? logs.body.data.find((row) => row.request_id === requestId) : null;
  evidence.debugLog = logRow;
  const redacted =
    logRow &&
    !String(logRow.prompt_excerpt).includes(email) &&
    !String(logRow.prompt_excerpt).includes(phone) &&
    String(logRow.prompt_excerpt).includes("[邮箱已脱敏]") &&
    String(logRow.prompt_excerpt).includes("[手机号已脱敏]");
  check(
    "GET /api/debug/logs 能查到本次请求且 prompt 已脱敏",
    logs.status === 200 && Boolean(logRow) && Boolean(redacted),
    `HTTP ${logs.status}, found=${Boolean(logRow)}, status=${logRow && logRow.status}, latency_ms=${logRow && logRow.latency_ms}`
  );

  // 6. invalid JSON / empty prompt / API 404
  const badJson = await jsonRequest(`${BASE_URL}/api/ai/debug`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{bad json"
  });
  check(
    "POST /api/ai/debug 非法 JSON 返回 400 INVALID_JSON",
    badJson.status === 400 && badJson.body && badJson.body.error && badJson.body.error.code === "INVALID_JSON",
    `HTTP ${badJson.status}, code=${badJson.body && badJson.body.error && badJson.body.error.code}`
  );

  const emptyPrompt = await jsonRequest(`${BASE_URL}/api/ai/debug`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "   " })
  });
  check(
    "POST /api/ai/debug 空 prompt 返回 400 VALIDATION_ERROR",
    emptyPrompt.status === 400 && emptyPrompt.body && emptyPrompt.body.error && emptyPrompt.body.error.code === "VALIDATION_ERROR",
    `HTTP ${emptyPrompt.status}, code=${emptyPrompt.body && emptyPrompt.body.error && emptyPrompt.body.error.code}`
  );

  const api404 = await jsonRequest(`${BASE_URL}/api/not-exist`);
  check(
    "未知 API 返回 JSON 404",
    api404.status === 404 && api404.body && api404.body.error && api404.body.error.code === "NOT_FOUND",
    `HTTP ${api404.status}, code=${api404.body && api404.body.error && api404.body.error.code}`
  );

  // 7. CORS
  const allowedCors = await jsonRequest(`${BASE_URL}/api/works?limit=1`, { headers: { Origin: "http://localhost:3000" } });
  check(
    "白名单 Origin 返回 Access-Control-Allow-Origin",
    allowedCors.headers.get("access-control-allow-origin") === "http://localhost:3000",
    `ACAO=${allowedCors.headers.get("access-control-allow-origin")}`
  );
  const deniedCors = await jsonRequest(`${BASE_URL}/api/works?limit=1`, { headers: { Origin: "https://evil.example" } });
  check(
    "非白名单 Origin 被 403 拒绝",
    deniedCors.status === 403 && deniedCors.body && deniedCors.body.error && deniedCors.body.error.code === "CORS_ORIGIN_DENIED",
    `HTTP ${deniedCors.status}, code=${deniedCors.body && deniedCors.body.error && deniedCors.body.error.code}`
  );

  // 8. static site and exposure boundary
  const home = await timedFetch(`${BASE_URL}/`);
  check("GET / 返回静态首页 HTML", home.res.status === 200 && home.text.includes("纸鸢") && home.text.includes("<!DOCTYPE html>"), `HTTP ${home.res.status}, bytes=${Buffer.byteLength(home.text)}`);
  const css = await timedFetch(`${BASE_URL}/assets/css/style.css`);
  check("GET /assets/css/style.css 返回 200", css.res.status === 200 && css.text.includes("--paper"), `HTTP ${css.res.status}, bytes=${Buffer.byteLength(css.text)}`);
  const postPage = await timedFetch(`${BASE_URL}/posts/2026-11-miniprogram-cloud.html`);
  check("GET /posts/2026-11-miniprogram-cloud.html 返回 200", postPage.res.status === 200 && postPage.text.includes("微信小程序"), `HTTP ${postPage.res.status}`);
  const dbLeak = await timedFetch(`${BASE_URL}/server/data/portfolio.sqlite`);
  check("数据库文件不通过静态服务暴露", dbLeak.res.status === 404 && !dbLeak.text.includes("SQLite format"), `HTTP ${dbLeak.res.status}`);
  const html404 = await timedFetch(`${BASE_URL}/definitely-not-found-page`);
  check("未知页面返回 404 页面", html404.res.status === 404 && html404.text.includes("404"), `HTTP ${html404.res.status}`);

  // 9. HTML references new pages later? Only check existing static here. Full link check is done separately.

  const failed = checks.filter((item) => !item.passed);
  const lines = [];
  lines.push("# 验收脚本实测记录（verification）");
  lines.push("");
  lines.push(`> 由 \`scripts/verify.js\` 在 ${generatedAt.toISOString()} 对 \`${BASE_URL}\` 真实请求生成。`);
  lines.push("");
  lines.push(`- 总计：${checks.length} 项；通过：${checks.length - failed.length} 项；失败：${failed.length} 项。`);
  lines.push("- 环境：Node " + process.version + ` / ${process.platform} ${process.arch}`);
  lines.push("");
  lines.push("| # | 检查项 | 结果 | 实测详情 |");
  lines.push("| ---: | --- | --- | --- |");
  checks.forEach((item, index) => {
    lines.push(`| ${index + 1} | ${item.name} | ${item.passed ? "通过" : "未通过"} | ${String(item.detail || "").replace(/\|/g, "\\|")} |`);
  });
  lines.push("");
  lines.push("## 关键响应摘录");
  lines.push("");
  lines.push("### `/api/health`");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(evidence.health, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("### `/api/works?tech=Node&limit=5`（只展示 meta 与第一条标题）");
  lines.push("");
  lines.push("```json");
  lines.push(
    JSON.stringify(
      {
        ok: evidence.works && evidence.works.ok,
        meta: evidence.works && evidence.works.meta,
        first: evidence.works && evidence.works.data && evidence.works.data[0]
          ? { id: evidence.works.data[0].id, title: evidence.works.data[0].title, tech_stack: evidence.works.data[0].tech_stack }
          : null
      },
      null,
      2
    )
  );
  lines.push("```");
  lines.push("");
  lines.push("### `POST /api/ai/debug`（Ollama 不可用时的结构化降级）");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(evidence.aiDebug, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("### `/api/debug/logs` 中对应记录（已脱敏）");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(evidence.debugLog, null, 2));
  lines.push("```");
  lines.push("");
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, lines.join("\n"), "utf8");
  console.log(`[verify] wrote ${OUT}`);
  if (failed.length) {
    console.error(`[verify] ${failed.length} check(s) failed`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[verify] failed: ${err.stack || err.message}`);
  process.exitCode = 1;
});
