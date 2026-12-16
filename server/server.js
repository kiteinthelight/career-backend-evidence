"use strict";

const { loadConfig } = require("./config");
const { openDatabase, initSchema, ensureDemoSeed, createRepository } = require("./db");
const { createLogger } = require("./logger");
const { createApp } = require("./app");

function start() {
  const config = loadConfig();
  const logger = createLogger(config.logDir);
  let db;
  try {
    db = openDatabase(config.dbPath);
    initSchema(db);
    const seeded = ensureDemoSeed(db);
    const repository = createRepository(db);
    const app = createApp({ config, db: repository, logger });

    const server = app.listen(config.port, () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : config.port;
      const started = {
        port,
        url: `http://localhost:${port}`,
        db_path: config.dbPath,
        db_driver: repository.driver,
        log_file: logger.file,
        ollama_host: config.ollamaHost,
        ollama_timeout_ms: config.ollamaTimeoutMs,
        seeded
      };
      logger.info("server_started", started);
      console.log(`[zhiyuan] static site + API: http://localhost:${port}`);
      console.log(`[zhiyuan] health: http://localhost:${port}/api/health`);
      console.log(`[zhiyuan] ollama: ${config.ollamaHost} (timeout ${config.ollamaTimeoutMs} ms)`);
      console.log(`[zhiyuan] log file: ${logger.file}`);
    });

    server.on("error", (err) => {
      logger.error("server_error", { message: err.message, code: err.code });
      console.error(`[zhiyuan] failed to start server: ${err.message}`);
      process.exitCode = 1;
    });

    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info("server_stopping", { signal });
      const forceTimer = setTimeout(() => process.exit(1), 5000);
      forceTimer.unref();
      server.close(() => {
        try {
          db.close();
        } catch (err) {
          // ignore close errors during shutdown
        }
        logger.close().then(() => process.exit(0));
      });
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (err) {
    logger.error("startup_failed", { message: err.message, stack: String(err.stack || "").slice(0, 800) });
    console.error("[zhiyuan] startup failed:", err.message);
    try {
      if (db) db.close();
    } catch (closeErr) {
      // ignore
    }
    logger.close().finally(() => process.exit(1));
  }
}

if (require.main === module) start();

module.exports = { start };
