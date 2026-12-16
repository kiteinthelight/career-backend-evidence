"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ValidationError,
  escapeLike,
  parseLimit,
  parseFilterText,
  redactSensitive,
  sanitizeExcerpt,
  normalizeImages,
  validateDebugPayload
} = require("../server/lib/validation");
const { isOriginAllowed } = require("../server/lib/cors");

test("escapeLike escapes SQL LIKE wildcards and backslash", () => {
  assert.equal(escapeLike("Node%_\\x"), "Node\\%\\_\\\\x");
});

test("parseLimit returns default and accepts valid integers", () => {
  assert.equal(parseLimit(undefined, { defaultValue: 20, max: 100 }), 20);
  assert.equal(parseLimit("", { defaultValue: 20, max: 100 }), 20);
  assert.equal(parseLimit("1"), 1);
  assert.equal(parseLimit("100"), 100);
});

test("parseLimit rejects zero, negative, decimal, and above max", () => {
  for (const bad of ["0", "-1", "1.5", "101", "abc", "1e2"]) {
    assert.throws(() => parseLimit(bad, { max: 100 }), (err) => err instanceof ValidationError && err.code === "VALIDATION_ERROR");
  }
});

test("parseFilterText trims and rejects too long or control chars", () => {
  assert.equal(parseFilterText("  Node.js  ", "tech"), "Node.js");
  assert.equal(parseFilterText(undefined, "tech"), "");
  assert.throws(() => parseFilterText("a".repeat(61), "tech"), ValidationError);
  assert.throws(() => parseFilterText("Node\u0000", "tech"), ValidationError);
});

test("redactSensitive masks email, phone, bearer token and key-value secrets", () => {
  const raw = "联系 me@example.com 或 13812345678；Bearer abc.def-123；api_key=sk-test-1234567890；sk-abcdefghijk";
  const out = redactSensitive(raw);
  assert.ok(!out.includes("me@example.com"));
  assert.ok(!out.includes("13812345678"));
  assert.ok(!out.includes("abc.def-123"));
  assert.ok(!out.includes("sk-test-1234567890"));
  assert.ok(!out.includes("sk-abcdefghijk"));
  assert.ok(out.includes("[邮箱已脱敏]"));
});

test("sanitizeExcerpt flattens whitespace and limits length", () => {
  const out = sanitizeExcerpt("line1\n\nline2\t" + "x".repeat(200), 20);
  assert.equal(out.length, 21);
  assert.ok(out.endsWith("…"));
  assert.ok(out.startsWith("line1 line2"));
});

test("normalizeImages strips data URL prefix and validates base64", () => {
  const images = normalizeImages(["data:image/png;base64,QUJDRA=="]);
  assert.deepEqual(images, ["QUJDRA=="]);
  assert.deepEqual(normalizeImages(undefined), []);
  assert.throws(() => normalizeImages("not-array"), ValidationError);
  assert.throws(() => normalizeImages(["data:text/plain;base64,QQ=="]), ValidationError);
  assert.throws(() => normalizeImages(["A", "B", "C"]), ValidationError);
});

test("validateDebugPayload applies defaults and validates fields", () => {
  assert.deepEqual(validateDebugPayload({ prompt: "  检查对齐  " }, { defaultModel: "llava" }), {
    prompt: "检查对齐",
    model: "llava",
    context: "",
    temperature: 0.35,
    images: []
  });

  const ok = validateDebugPayload(
    { prompt: "hi", model: "qwen2.5vl:7b", context: "ctx", temperature: 0.2, images: ["QUJD"] },
    { defaultModel: "llava" }
  );
  assert.equal(ok.model, "qwen2.5vl:7b");
  assert.equal(ok.temperature, 0.2);
  assert.deepEqual(ok.images, ["QUJD"]);

  assert.throws(() => validateDebugPayload({ prompt: "   " }), ValidationError);
  assert.throws(() => validateDebugPayload({ prompt: "x".repeat(4001) }), ValidationError);
  assert.throws(() => validateDebugPayload({ prompt: "hi", model: "bad model name" }), ValidationError);
  assert.throws(() => validateDebugPayload({ prompt: "hi", temperature: 1.5 }), ValidationError);
  assert.throws(() => validateDebugPayload({ prompt: "hi", context: 123 }), ValidationError);
});

test("isOriginAllowed allows self origin, whitelisted origin and wildcard, rejects others", () => {
  const allowed = ["http://localhost:3000", "null"];
  assert.equal(isOriginAllowed("http://localhost:3000", allowed, "http://localhost:3000"), true);
  assert.equal(isOriginAllowed("http://localhost:3000", allowed, "http://localhost:4000"), true);
  assert.equal(isOriginAllowed("http://localhost:4000", allowed, "http://localhost:4000"), true);
  assert.equal(isOriginAllowed("null", allowed, "http://localhost:3000"), true);
  assert.equal(isOriginAllowed("https://evil.example", allowed, "http://localhost:3000"), false);
  assert.equal(isOriginAllowed("https://evil.example", ["*"], "http://localhost:3000"), true);
});
