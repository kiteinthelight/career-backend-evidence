"use strict";

const fs = require("fs");
const path = require("path");

function createLogger(logDir, options = {}) {
  const { consoleEnabled = process.env.LOG_CONSOLE === "1" } = options;
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, "app.log");
  const stream = fs.createWriteStream(file, { flags: "a", encoding: "utf8" });

  stream.on("error", (err) => {
    console.error("[logger] failed to write app.log:", err.message);
  });

  function write(level, event, fields = {}) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...fields
    };
    const line = JSON.stringify(entry);
    stream.write(line + "\n");
    if (level === "error" || level === "warn") {
      console.error(line);
    } else if (consoleEnabled) {
      console.log(line);
    }
  }

  return {
    file,
    info(event, fields) {
      write("info", event, fields);
    },
    warn(event, fields) {
      write("warn", event, fields);
    },
    error(event, fields) {
      write("error", event, fields);
    },
    request(fields) {
      write("info", "request", fields);
    },
    close() {
      return new Promise((resolve) => {
        stream.end(() => resolve());
      });
    }
  };
}

module.exports = { createLogger };
