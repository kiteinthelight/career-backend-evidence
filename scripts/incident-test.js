"use strict";

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { once } = require("events");

const ROOT = path.resolve(__dirname, "..");
const LOG_DIR = path.join(ROOT, "server", "logs");
const LOG_FILE = path.join(LOG_DIR, "app.log");
const EVIDENCE_FILE = path.join(ROOT, "evidence", "incident-ollama-timeout.md");
const BEFORE_WINDOW_MS = 8000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startBlackhole() {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => sockets.delete(socket));
      // 故意不写任何响应：模拟“连接已建立但上游迟迟不返回”的挂起状态
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        host: `http://127.0.0.1:${port}`,
        getConnections: () => connections,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          })
      });
    });
  });
}

function removeDbFiles(dbPath) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(dbPath + suffix);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}

async function startBackend({ port, dbRelative, ollamaHost, timeoutMs = 5000, healthTimeoutMs = 1200 }) {
  const dbAbsolute = path.join(ROOT, dbRelative);
  removeDbFiles(dbAbsolute);
  const child = spawn(process.execPath, [path.join(ROOT, "server", "server.js")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbRelative,
      LOG_DIR: "server/logs",
      OLLAMA_HOST: ollamaHost,
      OLLAMA_TIMEOUT_MS: String(timeoutMs),
      OLLAMA_HEALTH_TIMEOUT_MS: String(healthTimeoutMs),
      LOG_CONSOLE: "0",
      NODE_ENV: "test"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`后端提前退出（code=${child.exitCode}）：${stderr || stdout}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 200) {
        return { child, port, baseUrl: `http://127.0.0.1:${port}`, getOutput: () => ({ stdout, stderr }) };
      }
    } catch (err) {
      // 服务还没就绪，继续轮询
    }
    await delay(150);
  }
  child.kill("SIGKILL");
  throw new Error(`后端在 15 秒内未就绪：${stderr || stdout}`);
}

async function stopBackend(handle) {
  if (!handle || !handle.child || handle.child.exitCode !== null) return;
  handle.child.kill("SIGTERM");
  const exited = await Promise.race([once(handle.child, "exit").then(() => true), delay(3000).then(() => false)]);
  if (!exited && handle.child.exitCode === null) {
    handle.child.kill("SIGKILL");
    await delay(200);
  }
}

async function postDebug(baseUrl, prompt) {
  const startedAt = performance.now();
  const res = await fetch(`${baseUrl}/api/ai/debug`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, model: "llava" }),
    signal: AbortSignal.timeout(12000)
  });
  const body = await res.json();
  return { status: res.status, durationMs: round(performance.now() - startedAt), body };
}

async function reproduceBefore(blackhole) {
  const controller = new AbortController();
  const startedAt = performance.now();
  let settled = false;
  const requestPromise = fetch(`${blackhole.host}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "llava",
      stream: false,
      messages: [{ role: "user", content: "before-fix reproduction without timeout" }]
    }),
    signal: controller.signal
  })
    .then(async (res) => {
      settled = true;
      return { kind: "response", status: res.status, text: await res.text() };
    })
    .catch((err) => {
      if (!settled && err && err.name === "AbortError") return { kind: "aborted" };
      return { kind: "error", message: err.message };
    });

  const winner = await Promise.race([
    requestPromise.then((value) => ({ type: "settled", value })),
    delay(BEFORE_WINDOW_MS).then(() => ({ type: "window_elapsed" }))
  ]);
  const elapsedMs = round(performance.now() - startedAt);
  if (winner.type === "window_elapsed") {
    controller.abort();
    await requestPromise;
    return { stillPending: true, elapsedMs, status: null };
  }
  return {
    stillPending: false,
    elapsedMs,
    status: winner.value && winner.value.status ? winner.value.status : null,
    detail: winner.value
  };
}

function readLogLines(requestId) {
  if (!fs.existsSync(LOG_FILE)) return [];
  return fs
    .readFileSync(LOG_FILE, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() && requestId && line.includes(requestId))
    .slice(-8);
}

async function main() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const generatedAt = new Date();
  const blackhole = await startBlackhole();
  let backends = [];

  try {
    // A. 修复前：没有超时保护的直连，在 8 秒观察窗口内仍未返回
    const before = await reproduceBefore(blackhole);
    if (!before.stillPending) {
      throw new Error(`修复前复现未按预期挂起：${JSON.stringify(before)}`);
    }

    // B. 端口不可达（真实 Ollama 未启动的等效模拟）：应快速失败并结构化降级
    const closedPort = await getFreePort();
    const closedBackend = await startBackend({
      port: await getFreePort(),
      dbRelative: "server/data/incident-closed.sqlite",
      ollamaHost: `http://127.0.0.1:${closedPort}`,
      timeoutMs: 5000
    });
    backends.push(closedBackend);
    const closedResult = await postDebug(closedBackend.baseUrl, "Ollama 端口不可达时，接口应在超时前快速返回结构化降级错误。");
    const closedHealth = await (await fetch(`${closedBackend.baseUrl}/api/health`)).json();
    if (closedResult.status !== 503 || closedResult.body.error.code !== "OLLAMA_UNAVAILABLE") {
      throw new Error(`端口不可达场景不符合预期：HTTP ${closedResult.status} ${JSON.stringify(closedResult.body)}`);
    }
    await stopBackend(closedBackend);

    // C. 修复后：TCP 黑洞模拟 Ollama 挂起，后端 5 秒超时应返回 504、落库并写日志
    const hangingBackend = await startBackend({
      port: await getFreePort(),
      dbRelative: "server/data/incident-hanging.sqlite",
      ollamaHost: blackhole.host,
      timeoutMs: 5000,
      healthTimeoutMs: 1200
    });
    backends.push(hangingBackend);

    const healthBefore = await (await fetch(`${hangingBackend.baseUrl}/api/health`)).json();
    const hangingResult = await postDebug(hangingBackend.baseUrl, "Ollama 挂起时，/api/ai/debug 应在 5 秒内返回结构化降级错误。");
    const requestId = hangingResult.body.request_id;

    if (hangingResult.status !== 504 || hangingResult.body.error.code !== "OLLAMA_TIMEOUT") {
      throw new Error(`超时场景不符合预期：HTTP ${hangingResult.status} ${JSON.stringify(hangingResult.body)}`);
    }
    if (hangingResult.durationMs > 6500) {
      throw new Error(`超时保护过慢：实测 ${hangingResult.durationMs} ms，超过 6500 ms 验证上限`);
    }

    const worksRes = await fetch(`${hangingBackend.baseUrl}/api/works?tech=Node&limit=2`);
    const worksBody = await worksRes.json();

    await delay(350);
    const logsRes = await fetch(`${hangingBackend.baseUrl}/api/debug/logs?limit=5`);
    const logsBody = await logsRes.json();
    const logRow = (logsBody.data || []).find((row) => row.request_id === requestId);
    if (!logRow) throw new Error("debug_logs 中未找到超时请求记录");
    if (logRow.status !== "timeout") throw new Error(`debug_logs 状态不符合预期：${logRow.status}`);

    const logLines = readLogLines(requestId);
    if (!logLines.some((line) => line.includes("ai_debug_degraded"))) {
      throw new Error("server/logs/app.log 中未找到 ai_debug_degraded 日志");
    }

    await delay(150);
    await stopBackend(hangingBackend);

    const lines = [];
    lines.push("# 故障复盘：Ollama 未启动/挂起时 `/api/ai/debug` 超时");
    lines.push("");
    lines.push(`> 本文由 \`scripts/incident-test.js\` 在 ${generatedAt.toISOString()} 真实运行后生成。修复前后数据均来自本次本机实验；未运行真实 Ollama 模型，因此模型成功回复路径标注为“未实测”。`);
    lines.push("");
    lines.push("## 1. 结论摘要");
    lines.push("");
    lines.push("| 场景 | 实测结果 | 耗时 | 是否通过 |");
    lines.push("| --- | --- | ---: | --- |");
    lines.push(
      `| 修复前：无超时保护直连挂起上游（TCP 黑洞） | ${BEFORE_WINDOW_MS} ms 观察窗口结束时请求仍处于 pending，只能由实验主动中止 | ≥ ${before.elapsedMs} ms（实验上限） | 复现成功 |`
    );
    lines.push(
      `| 修复后：Ollama 端口不可达（真实未启动等效） | HTTP ${closedResult.status}，\`${closedResult.body.error.code}\`，结构化 JSON + request_id | ${closedResult.durationMs} ms | ${closedResult.status === 503 && closedResult.durationMs < 6500 ? "通过" : "未通过"} |`
    );
    lines.push(
      `| 修复后：Ollama 挂起（TCP 黑洞） | HTTP ${hangingResult.status}，\`${hangingResult.body.error.code}\`，debug_logs 状态 \`${logRow.status}\` | ${hangingResult.durationMs} ms | ${hangingResult.durationMs < 6500 ? "通过" : "未通过"} |`
    );
    lines.push("");
    lines.push("## 2. 复现环境与命令");
    lines.push("");
    lines.push("| 项目 | 值 |");
    lines.push("| --- | --- |");
    lines.push(`| 生成时间 | ${generatedAt.toISOString()} |`);
    lines.push(`| Node.js | ${process.version} |`);
    lines.push(`| 操作系统 | ${process.platform} ${process.release ? process.release.name : ""} / ${process.arch} |`);
    lines.push(`| 真实 Ollama | 未启动：本机 \`http://127.0.0.1:11434\` 当前不可达；本次用“端口不可达 + TCP 黑洞”模拟 |`);
    lines.push(`| 黑洞端口 | \`${blackhole.host}\`（接受 TCP 连接但不返回任何 HTTP 响应，期间收到连接 ${blackhole.getConnections()} 次） |`);
    lines.push(`| 后端超时参数 | \`OLLAMA_TIMEOUT_MS=5000\`；健康探测 \`OLLAMA_HEALTH_TIMEOUT_MS=1200\` |`);
    lines.push("");
    lines.push("```bash");
    lines.push("npm run incident");
    lines.push("```");
    lines.push("");
    lines.push("脚本会临时启动黑洞端口与隔离数据库（`server/data/incident-*.sqlite`），并向 `server/logs/app.log` 追加真实请求日志；不会改动业务数据库 `server/data/portfolio.sqlite`。");
    lines.push("");
    lines.push("## 3. 现象、根因与修复动作");
    lines.push("");
    lines.push("### 3.1 现象");
    lines.push("");
    lines.push("- 原始 AI 调试面板由浏览器直接 `fetch` 本机 Ollama 的 `/api/chat`，没有超时控制；当 Ollama 未启动或上游卡住时，面板只能一直显示加载态。");
    lines.push("- 后端代理如果只写 `await fetch(...)` 而不设置 AbortController 超时，挂起的上游连接会让 HTTP 请求长期占用，前端拿不到明确错误，日志里也看不出是上游超时还是服务崩溃。");
    lines.push("");
    lines.push("### 3.2 修复前复现（无超时保护直连 TCP 黑洞）");
    lines.push("");
    lines.push("实验方式：向“接受连接但不响应”的本地端口发送与旧版前端相同的 `/api/chat` 请求，不设置超时；最多等待 8 秒，观察请求是否返回。");
    lines.push("");
    lines.push("```text");
    lines.push(`观察窗口: ${BEFORE_WINDOW_MS} ms`);
    lines.push(`实际观察: ${before.elapsedMs} ms`);
    lines.push(`窗口结束时仍未返回: ${before.stillPending ? "是（请求处于 pending，被实验主动 abort 清理）" : "否"}`);
    lines.push(`黑洞端口累计连接数: ${blackhole.getConnections()}`);
    lines.push("```");
    lines.push("");
    lines.push("> 说明：8 秒是实验观察上限，不是“请求只会卡 8 秒”。真正没有超时保护时，是否结束取决于操作系统 TCP 层，可能持续数十秒到数分钟，且前端没有结构化错误。");
    lines.push("");
    lines.push("### 3.3 修复动作");
    lines.push("");
    lines.push("1. **后端超时：**`server/lib/ollama.js` 用 `AbortController` + `setTimeout` 包裹整个 `/api/chat` 请求（连接、响应头、响应体读取），默认 `OLLAMA_TIMEOUT_MS=5000`。");
    lines.push("2. **结构化降级：**超时返回 HTTP 504 与 `{ ok:false, request_id, error:{ code:\"OLLAMA_TIMEOUT\", message, retryable, details }, fallback:{ mode:\"static\", ... } }`；端口不可达返回 HTTP 503 + `OLLAMA_UNAVAILABLE`，不会挂起。");
    lines.push("3. **可追踪：**每次 `/api/ai/debug` 都生成 `request_id`，写入 `debug_logs`（`status=timeout/upstream_error/success`、`latency_ms`、脱敏后的 `prompt_excerpt`），同时访问日志与降级事件写入 `server/logs/app.log`。");
    lines.push("4. **健康检查不拖死：**`/api/health` 用独立 1200 ms 超时探测 `/api/tags`，Ollama 不可达时返回 200 + `status:\"degraded\"`，数据库与其余接口保持可用。");
    lines.push("5. **前端降级：**`assets/js/ai-debug.js` 优先请求后端；收到结构化错误时展示错误码、消息与 request_id；后端整体不可达时回退到原本地 Ollama 直连说明。");
    lines.push("");
    lines.push("## 4. 修复后验证");
    lines.push("");
    lines.push("### 4.1 场景 A：Ollama 端口不可达（真实未启动等效）");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(closedHealth, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("请求 `POST /api/ai/debug`：");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(closedResult.body, null, 2));
    lines.push("```");
    lines.push("");
    lines.push(`- 实测 HTTP 状态：**${closedResult.status}**`);
    lines.push(`- 实测端到端耗时：**${closedResult.durationMs} ms**`);
    lines.push(`- 关键错误码：\`${closedResult.body.error.code}\``);
    lines.push("");
    lines.push("### 4.2 场景 B：Ollama 挂起（TCP 黑洞，模拟上游不响应）");
    lines.push("");
    lines.push("修后首个 `/api/health` 快照：");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(healthBefore, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("请求 `POST /api/ai/debug`（完整降级响应）：");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(hangingResult.body, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("`GET /api/debug/logs?limit=5` 中对应记录：");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(logRow, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("`server/logs/app.log` 中同一 `request_id` 的真实日志行：");
    lines.push("");
    lines.push("```jsonl");
    logLines.forEach((line) => lines.push(line));
    lines.push("```");
    lines.push("");
    lines.push("同时访问 `GET /api/works?tech=Node&limit=2` 验证 AI 降级不影响其他接口：");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify({ status: worksRes.status, ok: worksBody.ok, count: worksBody.data.length, request_id: worksBody.request_id }, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("### 4.3 修复前后对比");
    lines.push("");
    lines.push("| 指标 | 修复前 | 修复后 |");
    lines.push("| --- | --- | --- |");
    lines.push(`| 上游挂起时返回时间 | 8 秒观察窗口结束仍 pending | ${hangingResult.durationMs} ms 返回 HTTP ${hangingResult.status} |`);
    lines.push(`| 错误形态 | 无响应 / 只能前端超时 | 结构化 JSON，错误码 \`${hangingResult.body.error.code}\` |`);
    lines.push(`| 是否可追踪 | 无 request_id、无落库 | request_id=\`${requestId}\`，debug_logs.log_id=${logRow.id}，app.log 有对应事件 |`);
    lines.push(`| 端口不可达 | 原始直连只能等浏览器/网络层失败 | ${closedResult.durationMs} ms 返回 HTTP ${closedResult.status} + \`${closedResult.body.error.code}\` |`);
    lines.push(`| 其他接口可用性 | 不受影响但无统一说明 | \`/api/works\` 仍返回 HTTP ${worksRes.status}，${worksBody.data.length} 条数据 |`);
    lines.push("");
    lines.push("## 5. 未实测项与下一步");
    lines.push("");
    lines.push("- **真实 Ollama 成功路径未实测：**本机未安装/未启动 Ollama，也没有 `llava` 等视觉模型，因此 `/api/chat` 返回 200 并生成回复的路径只完成代码与单元验证，未拿到真实模型输出。");
    lines.push("- **人工补测：**启动 Ollama 并 `ollama pull llava` 后，执行 `curl -X POST http://localhost:3000/api/ai/debug -H \"Content-Type: application/json\" -d '{\"prompt\":\"用一句话说明你是谁\"}'`，确认返回 `ok:true` 与 `data.reply`，再打开 `/?debug=1` 面板截图。");
    lines.push("- 生产环境还应考虑：熔断/重试退避、并发上限、按模型队列、监控告警；当前最小版本只保证 5 秒超时 + 结构化降级 + 可追踪日志。");
    lines.push("");

    fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
    fs.writeFileSync(EVIDENCE_FILE, lines.join("\n"), "utf8");
    console.log(`[incident] wrote ${EVIDENCE_FILE}`);
    console.log(`[incident] before: pending at ${before.elapsedMs} ms window`);
    console.log(`[incident] closed port: HTTP ${closedResult.status} ${closedResult.body.error.code} in ${closedResult.durationMs} ms`);
    console.log(`[incident] hanging upstream: HTTP ${hangingResult.status} ${hangingResult.body.error.code} in ${hangingResult.durationMs} ms; log_id=${logRow.id}`);
  } finally {
    for (const handle of backends) {
      try {
        await stopBackend(handle);
      } catch (err) {
        // ignore cleanup errors
      }
    }
    await blackhole.close();
  }
}

main().catch((err) => {
  console.error(`[incident] failed: ${err.stack || err.message}`);
  process.exitCode = 1;
});
