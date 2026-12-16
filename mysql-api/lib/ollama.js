'use strict';

class OllamaError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.name = 'OllamaError';
    this.code = code;
    this.status = status;
    this.details = details || {};
  }
}

function causeCode(err) {
  return (err && err.cause && (err.cause.code || err.cause.message)) || (err && err.code) || 'UNKNOWN';
}

async function checkOllama(host, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = process.hrtime.bigint();
  const elapsed = () => Number(process.hrtime.bigint() - t0) / 1e6;
  try {
    const res = await fetch(`${host}/api/tags`, { signal: controller.signal });
    if (!res.ok) {
      return { status: 'error', reachable: false, host, latency_ms: Number(elapsed().toFixed(1)), http_status: res.status };
    }
    const data = await res.json();
    const models = Array.isArray(data.models) ? data.models.map((m) => m.name) : [];
    return { status: 'reachable', reachable: true, host, latency_ms: Number(elapsed().toFixed(1)), models };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    return {
      status: 'unreachable',
      reachable: false,
      host,
      latency_ms: Number(elapsed().toFixed(1)),
      error_code: aborted ? 'TIMEOUT' : causeCode(err),
      error: aborted ? `Ollama 健康检查超过 ${timeoutMs} ms 未响应` : '无法连接到 Ollama 服务',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function generateWithOllama({ host, model, prompt, timeoutMs, maxTokens = 120 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = process.hrtime.bigint();
  const elapsed = () => Number(process.hrtime.bigint() - t0) / 1e6;
  try {
    const res = await fetch(`${host}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { temperature: 0.3, num_predict: maxTokens },
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new OllamaError('OLLAMA_HTTP_ERROR', `Ollama 返回 HTTP ${res.status}`, 502, {
        host, upstream_status: res.status, body_excerpt: text.slice(0, 200), latency_ms: Number(elapsed().toFixed(1)),
      });
    }
    const data = await res.json();
    const answer = typeof data.response === 'string' ? data.response.trim() : '';
    if (!answer) {
      throw new OllamaError('OLLAMA_EMPTY_RESPONSE', 'Ollama 返回了空响应', 502, { host, latency_ms: Number(elapsed().toFixed(1)) });
    }
    return {
      answer,
      model: data.model || model,
      latency_ms: Number(elapsed().toFixed(1)),
      upstream_total_duration_ms: data.total_duration ? Math.round(data.total_duration / 1e6) : null,
      done_reason: data.done_reason || null,
    };
  } catch (err) {
    if (err instanceof OllamaError) throw err;
    if (err && err.name === 'AbortError') {
      throw new OllamaError('OLLAMA_TIMEOUT', `Ollama 在 ${timeoutMs} ms 内未完成生成，已返回规则降级建议`, 504, {
        timeout_ms: timeoutMs, host, latency_ms: Number(elapsed().toFixed(1)),
      });
    }
    const code = causeCode(err);
    throw new OllamaError('OLLAMA_UNAVAILABLE', `无法连接 Ollama（${host}，${code}）`, 503, {
      host, cause: code, latency_ms: Number(elapsed().toFixed(1)),
    });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { OllamaError, checkOllama, generateWithOllama };
