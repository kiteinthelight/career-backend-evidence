"use strict";

const { redactSensitive } = require("./validation");

class OllamaProxyError extends Error {
  constructor(code, message, status, details = {}) {
    super(message);
    this.name = "OllamaProxyError";
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryable = ["OLLAMA_TIMEOUT", "OLLAMA_UNAVAILABLE", "OLLAMA_UPSTREAM_ERROR"].includes(code);
  }
}

function elapsedMs(startedAt) {
  return Number(((Number(process.hrtime.bigint() - startedAt) / 1e6).toFixed(1)));
}

function causeCode(err) {
  if (err && err.cause && err.cause.code) return err.cause.code;
  if (err && err.code) return err.code;
  return "FETCH_FAILED";
}

async function checkOllamaHealth({ host, timeoutMs }) {
  const startedAt = process.hrtime.bigint();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${host}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    const text = await res.text();
    const latency = elapsedMs(startedAt);
    if (!res.ok) {
      return {
        status: "unreachable",
        reachable: false,
        host,
        latency_ms: latency,
        error_code: `HTTP_${res.status}`,
        error: `Ollama /api/tags 返回 HTTP ${res.status}`
      };
    }
    let data = {};
    try {
      data = JSON.parse(text);
    } catch (err) {
      return {
        status: "unreachable",
        reachable: false,
        host,
        latency_ms: latency,
        error_code: "BAD_RESPONSE",
        error: "Ollama /api/tags 返回的不是合法 JSON"
      };
    }
    const names = Array.isArray(data.models) ? data.models.map((m) => m && m.name).filter(Boolean) : [];
    return {
      status: "ok",
      reachable: true,
      host,
      latency_ms: latency,
      models_count: names.length,
      models: names.slice(0, 10)
    };
  } catch (err) {
    const latency = elapsedMs(startedAt);
    const timedOut = controller.signal.aborted || err.name === "AbortError" || err.name === "TimeoutError";
    return {
      status: "unreachable",
      reachable: false,
      host,
      latency_ms: latency,
      error_code: timedOut ? "TIMEOUT" : causeCode(err),
      error: timedOut ? `Ollama 健康检查超过 ${timeoutMs} ms 未响应` : "无法连接到 Ollama 服务"
    };
  } finally {
    clearTimeout(timer);
  }
}

const SYSTEM_PROMPT = [
  "你是资深前端调试工程师，正在帮一名软件工程学生调试他的个人作品集网站。",
  "页面技术栈：原生 HTML + CSS + 原生 JavaScript，暖调胶片风（米白纸底 #FAF6ED、浅暖黄 #E3B27A、淡青 #9DBDB5、低饱和天空蓝 #A7BFD2），标题用楷体/衬线字体栈。",
  "如果收到截图，先客观描述实际看到的问题（对齐、间距、溢出、对比度、层级），不要编造截图里没有的东西。",
  "用“问题 → 原因 → 修复”的结构回答；修复代码放在 ```css 或 ```html 代码块中，并注明选择器。",
  "用中文回答，语气直接，不客套。如果页面没有明显问题，直接说明并给 1-2 条可选建议。"
].join("\n");

function buildChatMessages({ prompt, context, images }) {
  const userContent = context ? `${prompt}\n\n--- 页面上下文 ---\n${context}` : prompt;
  const userMessage = { role: "user", content: userContent };
  if (images && images.length) userMessage.images = images;
  return [
    { role: "system", content: SYSTEM_PROMPT },
    userMessage
  ];
}

async function chatWithOllama({ host, timeoutMs, model, messages, temperature = 0.35 }) {
  const startedAt = process.hrtime.bigint();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res = null;
  let text = "";

  try {
    res = await fetch(`${host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        messages,
        options: { temperature }
      }),
      signal: controller.signal
    });
    text = await res.text();
  } catch (err) {
    const latency = elapsedMs(startedAt);
    const timedOut =
      controller.signal.aborted ||
      err.name === "AbortError" ||
      err.name === "TimeoutError" ||
      (err.cause && (err.cause.code === "UND_ERR_CONNECT_TIMEOUT" || err.cause.code === "UND_ERR_HEADERS_TIMEOUT"));
    if (timedOut) {
      throw new OllamaProxyError(
        "OLLAMA_TIMEOUT",
        `Ollama 在 ${timeoutMs} ms 内未响应，已返回结构化降级错误；静态页面、作品与文章接口不受影响。`,
        504,
        { timeout_ms: timeoutMs, host, latency_ms: latency }
      );
    }
    const code = causeCode(err);
    throw new OllamaProxyError(
      "OLLAMA_UNAVAILABLE",
      `无法连接 Ollama（${host}，${code}）。请确认已执行 ollama serve 并已拉取模型；静态页面、作品与文章接口不受影响。`,
      503,
      { host, cause: code, latency_ms: latency }
    );
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = elapsedMs(startedAt);

  if (!res.ok) {
    const excerpt = redactSensitive(text).replace(/\s+/g, " ").trim().slice(0, 200);
    if (res.status === 404) {
      throw new OllamaProxyError(
        "OLLAMA_MODEL_NOT_FOUND",
        `Ollama 中未找到模型 ${model}，请先执行 ollama pull ${model}。`,
        502,
        { upstream_status: 404, model, upstream_excerpt: excerpt, latency_ms: latencyMs }
      );
    }
    if (res.status === 400) {
      throw new OllamaProxyError(
        "OLLAMA_BAD_REQUEST",
        "Ollama 拒绝了本次请求（HTTP 400），请检查模型是否支持多模态输入或请求内容是否过长。",
        502,
        { upstream_status: 400, upstream_excerpt: excerpt, latency_ms: latencyMs }
      );
    }
    throw new OllamaProxyError(
      "OLLAMA_UPSTREAM_ERROR",
      `Ollama 上游返回 HTTP ${res.status}，已降级返回结构化错误。`,
      502,
      { upstream_status: res.status, upstream_excerpt: excerpt, latency_ms: latencyMs }
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new OllamaProxyError("OLLAMA_BAD_RESPONSE", "Ollama 返回的不是合法 JSON。", 502, {
      latency_ms: latencyMs
    });
  }

  const reply = data && data.message && typeof data.message.content === "string" ? data.message.content : data.response;
  if (typeof reply !== "string" || !reply.trim()) {
    throw new OllamaProxyError("OLLAMA_EMPTY_RESPONSE", "Ollama 返回了空内容。", 502, {
      latency_ms: latencyMs,
      model
    });
  }

  return { reply: reply.trim(), latencyMs, model: (data && data.model) || model };
}

module.exports = { OllamaProxyError, checkOllamaHealth, buildChatMessages, chatWithOllama, elapsedMs };
