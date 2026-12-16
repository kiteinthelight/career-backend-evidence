"use strict";

class ValidationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ValidationError";
    this.code = "VALIDATION_ERROR";
    this.status = 400;
    this.details = details;
  }
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, "\\$&");
}

function parseLimit(raw, options = {}) {
  const { defaultValue = 20, max = 100 } = options;
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new ValidationError("limit 必须是正整数", { field: "limit", max });
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ValidationError(`limit 必须在 1 到 ${max} 之间`, { field: "limit", max });
  }
  return value;
}

function parseFilterText(raw, field, options = {}) {
  const { maxLength = 60 } = options;
  if (raw === undefined || raw === null) return "";
  if (Array.isArray(raw)) {
    throw new ValidationError(`${field} 只能传一个值`, { field });
  }
  const text = String(raw).trim();
  if (text.length > maxLength) {
    throw new ValidationError(`${field} 长度不能超过 ${maxLength} 个字符`, { field, maxLength });
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new ValidationError(`${field} 不能包含控制字符`, { field });
  }
  return text;
}

function redactSensitive(input) {
  let text = String(input === undefined || input === null ? "" : input);
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[邮箱已脱敏]");
  text = text.replace(/\b1[3-9]\d{9}\b/g, "[手机号已脱敏]");
  text = text.replace(/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, "[密钥已脱敏]");
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [令牌已脱敏]");
  text = text.replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[已脱敏]");
  return text;
}

function sanitizeExcerpt(input, maxLength = 160) {
  const flat = redactSensitive(input).replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return flat.slice(0, maxLength) + "…";
}

function normalizeImages(images) {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images)) {
    throw new ValidationError("images 必须是数组", { field: "images" });
  }
  if (images.length > 2) {
    throw new ValidationError("images 最多 2 张", { field: "images", maxItems: 2 });
  }
  return images.map((item, index) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new ValidationError(`images[${index}] 必须是非空字符串`, { field: "images" });
    }
    const raw = item.trim().replace(/^data:image\/(?:png|jpe?g|webp);base64,/i, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length > 3000000) {
      throw new ValidationError(`images[${index}] 不是有效的 base64 图片或体积过大`, { field: "images" });
    }
    return raw;
  });
}

function validateDebugPayload(body, options = {}) {
  const { defaultModel = "llava" } = options;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("请求体必须是 JSON 对象");
  }

  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw new ValidationError("prompt 不能为空", { field: "prompt" });
  }
  const prompt = body.prompt.trim();
  if (prompt.length > 4000) {
    throw new ValidationError("prompt 长度不能超过 4000 个字符", { field: "prompt", maxLength: 4000 });
  }

  let model = defaultModel;
  if (body.model !== undefined && body.model !== null && body.model !== "") {
    if (typeof body.model !== "string" || !/^[A-Za-z0-9._:/-]{1,80}$/.test(body.model.trim())) {
      throw new ValidationError("model 名称只能包含字母、数字、点、下划线、冒号、斜杠和连字符，长度不超过 80", {
        field: "model"
      });
    }
    model = body.model.trim();
  }

  let context = "";
  if (body.context !== undefined && body.context !== null) {
    if (typeof body.context !== "string") {
      throw new ValidationError("context 必须是字符串", { field: "context" });
    }
    context = body.context.slice(0, 4000);
  }

  let temperature = 0.35;
  if (body.temperature !== undefined && body.temperature !== null) {
    const num = Number(body.temperature);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw new ValidationError("temperature 必须在 0 到 1 之间", { field: "temperature" });
    }
    temperature = num;
  }

  return { prompt, model, context, temperature, images: normalizeImages(body.images) };
}

module.exports = {
  ValidationError,
  escapeLike,
  parseLimit,
  parseFilterText,
  redactSensitive,
  sanitizeExcerpt,
  normalizeImages,
  validateDebugPayload
};
