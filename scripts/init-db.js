"use strict";

const { loadConfig } = require("../server/config");
const { openDatabase, initSchema, resetSchema, ensureDemoSeed, createRepository } = require("../server/db");

const reset = process.argv.includes("--reset");
const config = loadConfig();
const db = openDatabase(config.dbPath);

try {
  if (reset) resetSchema(db);
  else initSchema(db);
  const seeded = ensureDemoSeed(db);
  const repository = createRepository(db);
  console.log(
    JSON.stringify(
      {
        ok: true,
        db_path: config.dbPath,
        driver: repository.driver,
        reset,
        seeded,
        stats: repository.getStats()
      },
      null,
      2
    )
  );
} finally {
  db.close();
}
