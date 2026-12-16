'use strict';

const fs = require('fs');
const path = require('path');

function createLogger(logDir) {
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, 'app.log');

  function write(level, event, fields) {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields || {}),
    });
    fs.appendFile(file, line + '\n', () => {});
  }

  return {
    file,
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

module.exports = { createLogger };
