"use strict";

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const pkg = require("../package.json");
const { ValidationError, parseLimit, parseFilterText, sanitizeExcerpt, validateDebugPayload } = require("./lib/validation");
const { isOriginAllowed, corsHeaders } = require("./lib/cors");
const { checkOllamaHealth, chatWithOllama, buildChatMessages, OllamaProxyError, elapsedMs } = require("./lib/ollama");

const STATIC_PAGES = new Set(["index.html", "about.html", "skills.html", "works.html", "writing.html", "404.html"]);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function isApiRequest(req) {
  return req.path === "/api" || req.path.startsWith("/api/");
}

function createApp({ config, db, logger }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);

  // 1) 请求 ID + 统一访问日志
  app.use((req, res, next) => {
    req.id = `req_${crypto.randomBytes(6).toString("hex")}`;
    req.startedAt = process.hrtime.bigint();
    res.setHeader("X-Request-Id", req.id);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.on("finish", () => {
      logger.request({
        request_id: req.id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: elapsedMs(req.startedAt)
      });
    });
    next();
  });

  // 2) CORS：白名单 + 同源始终允许
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();
    const selfOrigin = `${req.protocol}://${req.get("host")}`;
    if (isOriginAllowed(origin, config.allowedOrigins, selfOrigin)) {
      Object.entries(corsHeaders(origin, config.allowedOrigins)).forEach(([key, value]) => res.setHeader(key, value));
      if (req.method === "OPTIONS") return res.status(204).end();
      return next();
    }
    if (req.method === "OPTIONS" || isApiRequest(req)) {
      logger.warn("cors_origin_denied", { request_id: req.id, origin, path: req.path });
      return res.status(403).json({
        ok: false,
        request_id: req.id,
        error: {
          code: "CORS_ORIGIN_DENIED",
          message: "该 Origin 不在 ALLOWED_ORIGIN 白名单中",
          retryable: false,
          details: { origin }
        }
      });
    }
    return next();
  });

  // 3) JSON 请求体解析（体积上限可配置）
  app.use(express.json({ limit: config.bodyLimit }));

  // 4) API 响应禁止缓存
  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  function safeInsertDebugLog(entry) {
    try {
      return db.insertDebugLog(entry);
    } catch (err) {
      logger.error("debug_log_insert_failed", {
        request_id: entry && entry.requestId,
        message: err.message
      });
      return null;
    }
  }

  // ---------- GET /api/health ----------
  app.get(
    "/api/health",
    asyncRoute(async (req, res) => {
      let dbStatus = { status: "ok" };
      try {
        const stats = db.getStats();
        dbStatus = { status: "ok", driver: db.driver, works: stats.works, posts: stats.posts, debug_logs: stats.debug_logs };
      } catch (err) {
        logger.error("health_db_error", { request_id: req.id, message: err.message });
        dbStatus = { status: "error" };
      }

      const ollama = await checkOllamaHealth({ host: config.ollamaHost, timeoutMs: config.ollamaHealthTimeoutMs });
      const dbOk = dbStatus.status === "ok";
      const status = dbOk ? (ollama.reachable ? "ok" : "degraded") : "error";

      res.status(dbOk ? 200 : 503).json({
        ok: dbOk,
        status,
        service: "zhiyuan-portfolio-api",
        version: pkg.version,
        timestamp: new Date().toISOString(),
        uptime_s: Number(process.uptime().toFixed(1)),
        request_id: req.id,
        db: dbStatus,
        ollama
      });
    })
  );

  // ---------- GET /api/works?tech=&limit= ----------
  app.get(
    "/api/works",
    asyncRoute(async (req, res) => {
      const tech = parseFilterText(req.query.tech, "tech", { maxLength: 60 });
      const limit = parseLimit(req.query.limit, { defaultValue: 20, max: 100 });
      const rows = db.listWorks({ tech, limit });
      res.json({
        ok: true,
        request_id: req.id,
        data: rows,
        meta: { count: rows.length, limit, tech: tech || null }
      });
    })
  );

  // ---------- GET /api/posts?tag=&limit= ----------
  app.get(
    "/api/posts",
    asyncRoute(async (req, res) => {
      const tag = parseFilterText(req.query.tag, "tag", { maxLength: 60 });
      const limit = parseLimit(req.query.limit, { defaultValue: 20, max: 100 });
      const rows = db.listPosts({ tag, limit });
      res.json({
        ok: true,
        request_id: req.id,
        data: rows,
        meta: { count: rows.length, limit, tag: tag || null }
      });
    })
  );

  // ---------- POST /api/ai/debug ----------
  app.post(
    "/api/ai/debug",
    asyncRoute(async (req, res) => {
      const startedAt = process.hrtime.bigint();
      const rawPrompt = req.body && typeof req.body.prompt === "string" ? req.body.prompt : "";
      const rawModel =
        req.body && typeof req.body.model === "string" && req.body.model.trim()
          ? req.body.model.trim().slice(0, 80)
          : config.ollamaModel;

      let payload;
      try {
        payload = validateDebugPayload(req.body, { defaultModel: config.ollamaModel });
      } catch (err) {
        if (err instanceof ValidationError) {
          safeInsertDebugLog({
            requestId: req.id,
            model: rawModel || "unknown",
            promptExcerpt: sanitizeExcerpt(rawPrompt || "[缺少 prompt]", 160) || "[空 prompt]",
            status: "validation_error",
            latencyMs: elapsedMs(startedAt),
            errorMessage: `${err.code}: ${err.message}`
          });
        }
        throw err;
      }

      const promptExcerpt = sanitizeExcerpt(payload.prompt, 160);

      try {
        const messages = buildChatMessages({ prompt: payload.prompt, context: payload.context, images: payload.images });
        const result = await chatWithOllama({
          host: config.ollamaHost,
          timeoutMs: config.ollamaTimeoutMs,
          model: payload.model,
          messages,
          temperature: payload.temperature
        });
        const latencyMs = elapsedMs(startedAt);
        const logId = safeInsertDebugLog({
          requestId: req.id,
          model: payload.model,
          promptExcerpt,
          status: "success",
          latencyMs: result.latencyMs,
          errorMessage: null
        });
        logger.info("ai_debug_success", {
          request_id: req.id,
          model: payload.model,
          latency_ms: result.latencyMs,
          log_id: logId
        });
        res.json({
          ok: true,
          request_id: req.id,
          data: {
            reply: result.reply,
            model: result.model,
            latency_ms: result.latencyMs,
            source: "ollama",
            log_id: logId
          },
          meta: { request_latency_ms: latencyMs }
        });
      } catch (err) {
        if (err instanceof OllamaProxyError) {
          const latencyMs = elapsedMs(startedAt);
          const logStatus = err.code === "OLLAMA_TIMEOUT" ? "timeout" : "upstream_error";
          const logId = safeInsertDebugLog({
            requestId: req.id,
            model: payload.model,
            promptExcerpt,
            status: logStatus,
            latencyMs,
            errorMessage: `${err.code}: ${err.message}`
          });
          logger.warn("ai_debug_degraded", {
            request_id: req.id,
            code: err.code,
            status: err.status,
            model: payload.model,
            latency_ms: latencyMs,
            log_id: logId
          });
          return res.status(err.status).json({
            ok: false,
            request_id: req.id,
            error: {
              code: err.code,
              message: err.message,
              retryable: err.retryable,
              details: err.details || {}
            },
            fallback: {
              mode: "static",
              message: "AI 调试暂不可用时，作品集静态页面与 /api/works、/api/posts 仍可正常使用。"
            },
            meta: { model: payload.model, timeout_ms: config.ollamaTimeoutMs, latency_ms: latencyMs, log_id: logId }
          });
        }
        safeInsertDebugLog({
          requestId: req.id,
          model: payload.model,
          promptExcerpt,
          status: "internal_error",
          latencyMs: elapsedMs(startedAt),
          errorMessage: "INTERNAL_ERROR: unexpected failure while handling /api/ai/debug"
        });
        throw err;
      }
    })
  );

  // ---------- GET /api/debug/logs?limit=20 ----------
  app.get(
    "/api/debug/logs",
    asyncRoute(async (req, res) => {
      const limit = parseLimit(req.query.limit, { defaultValue: 20, max: 100 });
      const rows = db.listDebugLogs(limit);
      res.json({
        ok: true,
        request_id: req.id,
        data: rows,
        meta: { count: rows.length, limit }
      });
    })
  );

  // API 404：必须在静态路由之前拦截，避免返回 HTML
  app.use("/api", (req, res) => {
    const requestPath = (req.originalUrl || req.url || req.path).split("?")[0];
    res.status(404).json({
      ok: false,
      request_id: req.id,
      error: { code: "NOT_FOUND", message: `接口不存在：${req.method} ${requestPath}`, retryable: false }
    });
  });

  // ---------- 静态站点（只暴露站点需要的目录与页面，不暴露 server/、.env、数据库） ----------
  const staticOptions = {
    dotfiles: "ignore",
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (/\.(?:md|txt)$/i.test(filePath)) {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
      }
    }
  };
  app.use("/assets", express.static(path.join(config.root, "assets"), staticOptions));
  app.use("/posts", express.static(path.join(config.root, "posts"), { ...staticOptions, extensions: ["html"] }));
  app.use("/evidence", express.static(path.join(config.root, "evidence"), staticOptions));

  app.get("/", (req, res) => {
    res.sendFile(path.join(config.root, "index.html"));
  });
  app.get("/:page", (req, res, next) => {
    if (!STATIC_PAGES.has(req.params.page)) return next();
    return res.sendFile(path.join(config.root, req.params.page));
  });

  // 非 API 404：返回与 GitHub Pages 一致的 404 页面
  app.use((req, res) => {
    res.status(404).sendFile(path.join(config.root, "404.html"));
  });

  // ---------- 统一错误处理 ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    let status = 500;
    let code = "INTERNAL_ERROR";
    let message = "服务器内部错误，请稍后重试。";
    let details;

    if (err instanceof ValidationError) {
      status = 400;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err && err.type === "entity.parse.failed") {
      status = 400;
      code = "INVALID_JSON";
      message = "请求体不是合法 JSON，请检查引号、逗号与括号。";
    } else if (err && err.type === "entity.too.large") {
      status = 413;
      code = "PAYLOAD_TOO_LARGE";
      message = "请求体超过大小上限。";
    } else if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      status = err.status;
      code = "BAD_REQUEST";
      message = "请求格式不正确。";
    }

    if (status >= 500) {
      logger.error("request_failed", {
        request_id: req.id,
        method: req.method,
        path: req.path,
        status,
        code,
        message: err && err.message ? err.message : String(err),
        stack: err && err.stack ? String(err.stack).split("\n").slice(0, 6).join(" | ") : undefined
      });
    }

    if (isApiRequest(req)) {
      const body = {
        ok: false,
        request_id: req.id,
        error: { code, message, retryable: status >= 500 }
      };
      if (details) body.error.details = details;
      return res.status(status).json(body);
    }

    return res.status(status).type("text/plain; charset=utf-8").send(`${status} ${code}\n${message}\n`);
  });

  return app;
}

module.exports = { createApp };
