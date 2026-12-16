"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { initTestData } = require("./init-test-data");
const { openDatabase } = require("../server/db");

const VARIANT = process.env.BENCH_VARIANT || "default";
const VARIANT_CONFIG = {
  default: { warmup: 3, runs: 30 },
  quick: { warmup: 1, runs: 5 }
};
const { warmup, runs } = VARIANT_CONFIG[VARIANT] || VARIANT_CONFIG.default;

const WORKS_SQL = `
  SELECT id, title, summary, tech_stack, created_at
  FROM works
  WHERE tech_stack LIKE ? ESCAPE '\\'
  ORDER BY created_at DESC, id DESC
  LIMIT ?
`;
const POSTS_SQL = `
  SELECT id, slug, title, summary, tags, published_at
  FROM posts
  WHERE tags LIKE ? ESCAPE '\\'
  ORDER BY published_at DESC, id DESC
  LIMIT ?
`;
const WORKS_PATTERN = "%Node%";
const POSTS_PATTERN = "%后端%";
const LIMIT = 20;
const WORK_INDEX_SQL = "CREATE INDEX idx_works_created_at ON works (created_at)";
const POST_INDEX_SQL = "CREATE INDEX idx_posts_published_at ON posts (published_at)";

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const nearestRank = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
  return {
    samples: sorted.length,
    min: round(sorted[0]),
    mean: round(sum / sorted.length),
    median: round(nearestRank(0.5)),
    p95: round(nearestRank(0.95)),
    max: round(sorted[sorted.length - 1]),
    raw: samplesMs.map((v) => round(v))
  };
}

function timeQuery(db, sql, params, count) {
  const stmt = db.prepare(sql);
  const samples = [];
  let rows = [];
  for (let i = 0; i < count; i += 1) {
    const startedAt = process.hrtime.bigint();
    rows = stmt.all(...params);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    samples.push(elapsedMs);
  }
  return { rows, ...summarize(samples) };
}

function planRows(db, sql, params) {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => `${row.id}|${row.parent}|${row.detail}`);
}

function table(label, result) {
  return `| ${label} | ${result.samples} | ${result.min} | ${result.mean} | ${result.median} | ${result.p95} | ${result.max} |`;
}

function changeText(before, after) {
  const deltaPct = ((before.median - after.median) / before.median) * 100;
  const speedup = before.median / after.median;
  return {
    deltaPct: round(deltaPct, 1),
    speedup: round(speedup, 2),
    summary:
      before.median === after.median
        ? "中位耗时持平"
        : `${after.median < before.median ? "下降" : "上升"} ${Math.abs(round(deltaPct, 1))}%（约 ${round(speedup, 2)}× 速度比）`
  };
}

function main() {
  const startedAt = new Date();
  const init = initTestData();
  const db = openDatabase(init.dbPath);

  try {
    const sqliteVersion = db.prepare("SELECT sqlite_version() AS v").get().v;
    const workRows = db.prepare("SELECT COUNT(*) AS n FROM works").get().n;
    const postRows = db.prepare("SELECT COUNT(*) AS n FROM posts").get().n;

    const beforeIndexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all();
    const plansBefore = {
      works: planRows(db, WORKS_SQL, [WORKS_PATTERN, LIMIT]),
      posts: planRows(db, POSTS_SQL, [POSTS_PATTERN, LIMIT]),
      worksCount: planRows(db, "SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'", [WORKS_PATTERN])
    };

    // 预热，排除首次 prepare / 页缓存冷启动的偶发开销
    for (let i = 0; i < warmup; i += 1) {
      db.prepare(WORKS_SQL).all(WORKS_PATTERN, LIMIT);
      db.prepare(POSTS_SQL).all(POSTS_PATTERN, LIMIT);
      db.prepare("SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'").get(WORKS_PATTERN);
    }

    const worksBefore = timeQuery(db, WORKS_SQL, [WORKS_PATTERN, LIMIT], runs);
    const postsBefore = timeQuery(db, POSTS_SQL, [POSTS_PATTERN, LIMIT], runs);
    const countBefore = timeQuery(db, "SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'", [WORKS_PATTERN], runs);

    const indexStartedAt = process.hrtime.bigint();
    db.exec(WORK_INDEX_SQL);
    db.exec(POST_INDEX_SQL);
    const indexBuildMs = Number((Number(process.hrtime.bigint() - indexStartedAt) / 1e6).toFixed(2));

    const plansAfter = {
      works: planRows(db, WORKS_SQL, [WORKS_PATTERN, LIMIT]),
      posts: planRows(db, POSTS_SQL, [POSTS_PATTERN, LIMIT]),
      worksCount: planRows(db, "SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'", [WORKS_PATTERN])
    };

    for (let i = 0; i < warmup; i += 1) {
      db.prepare(WORKS_SQL).all(WORKS_PATTERN, LIMIT);
      db.prepare(POSTS_SQL).all(POSTS_PATTERN, LIMIT);
      db.prepare("SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'").get(WORKS_PATTERN);
    }

    const worksAfter = timeQuery(db, WORKS_SQL, [WORKS_PATTERN, LIMIT], runs);
    const postsAfter = timeQuery(db, POSTS_SQL, [POSTS_PATTERN, LIMIT], runs);
    const countAfter = timeQuery(db, "SELECT COUNT(*) AS n FROM works WHERE tech_stack LIKE ? ESCAPE '\\'", [WORKS_PATTERN], runs);

    const sameWorkRows = JSON.stringify(worksBefore.rows.map((r) => r.id)) === JSON.stringify(worksAfter.rows.map((r) => r.id));
    const samePostRows = JSON.stringify(postsBefore.rows.map((r) => r.id)) === JSON.stringify(postsAfter.rows.map((r) => r.id));
    const worksChange = changeText(worksBefore, worksAfter);
    const postsChange = changeText(postsBefore, postsAfter);
    const countChange = changeText(countBefore, countAfter);

    const indexed = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all();
    const dbSize = fs.statSync(init.dbPath).size;

    let worksConclusion;
    if (worksChange.deltaPct >= 30) {
      worksConclusion = `有索引后中位耗时${worksChange.summary}，差异明显。`;
    } else if (worksChange.deltaPct >= 10) {
      worksConclusion = `有索引后中位耗时${worksChange.summary}，差异可见但不夸张。`;
    } else {
      worksConclusion = `差异不显著：有索引后中位耗时${worksChange.summary}。`;
    }

    let postsConclusion;
    if (postsChange.deltaPct >= 30) postsConclusion = `有索引后中位耗时${postsChange.summary}，差异明显。`;
    else if (postsChange.deltaPct >= 10) postsConclusion = `有索引后中位耗时${postsChange.summary}，差异可见但不夸张。`;
    else postsConclusion = `差异不显著：有索引后中位耗时${postsChange.summary}。`;

    const lines = [];
    lines.push("# SQLite 索引前后实测（bench-query）");
    lines.push("");
    lines.push(`> 本文由 \`scripts/bench-query.js\` 在 ${startedAt.toISOString()} 自动生成；所有耗时均来自本次本机真实运行，没有手工改写数字。`);
    lines.push("");
    lines.push("## 1. 运行环境与命令");
    lines.push("");
    lines.push("| 项目 | 值 |");
    lines.push("| --- | --- |");
    lines.push(`| 生成时间 | ${startedAt.toISOString()} |`);
    lines.push(`| Node.js | ${process.version} |`);
    lines.push(`| SQLite | ${sqliteVersion}（驱动：${db.driver}） |`);
    lines.push(`| 操作系统 | ${os.type()} ${os.release()} / ${os.arch()} |`);
    lines.push(`| CPU | ${(os.cpus()[0] && os.cpus()[0].model) || "unknown"}（${os.cpus().length} 逻辑核） |`);
    lines.push(`| 测试库 | \`${path.relative(path.resolve(__dirname, ".."), init.dbPath).replace(/\\/g, "/")}\`（${(dbSize / 1024 / 1024).toFixed(2)} MB） |`);
    lines.push(`| 数据量 | works ${workRows} 行；posts ${postRows} 行（全部为合成压测数据） |`);
    lines.push(`| 每项测量 | 预热 ${warmup} 次 + 正式 ${runs} 次；每次执行完整 SELECT 并取回 ${LIMIT} 行 |`);
    lines.push("");
    lines.push("```bash");
    lines.push("npm run init-test-data");
    lines.push("npm run bench:query");
    lines.push("```");
    lines.push("");
    lines.push("## 2. 测试 SQL 与索引");
    lines.push("");
    lines.push("**works 查询（筛选 + 按时间排序 + LIMIT）：**");
    lines.push("");
    lines.push("```sql");
    lines.push(WORKS_SQL.trim());
    lines.push("-- 参数：" + `'${WORKS_PATTERN}'`, LIMIT);
    lines.push("```");
    lines.push("");
    lines.push("**posts 查询（标签筛选 + 按发布时间排序 + LIMIT）：**");
    lines.push("");
    lines.push("```sql");
    lines.push(POSTS_SQL.trim());
    lines.push("-- 参数：" + `'${POSTS_PATTERN}'`, LIMIT);
    lines.push("```");
    lines.push("");
    lines.push("**索引语句（索引前库中业务索引数量：" + beforeIndexes.length + "）：**");
    lines.push("");
    lines.push("```sql");
    lines.push(WORK_INDEX_SQL + ";");
    lines.push(POST_INDEX_SQL + ";");
    lines.push("```");
    lines.push("");
    lines.push(`本次创建索引耗时：**${indexBuildMs} ms**（两个索引合计，作用于 ${workRows + postRows} 行合成数据）。`);
    lines.push("");
    lines.push("## 3. 执行计划（EXPLAIN QUERY PLAN）");
    lines.push("");
    lines.push("| 查询 | 无索引 | 有索引 |");
    lines.push("| --- | --- | --- |");
    lines.push(`| works 筛选+排序 | \`${plansBefore.works.join(" / ")}\` | \`${plansAfter.works.join(" / ")}\` |`);
    lines.push(`| posts 标签+排序 | \`${plansBefore.posts.join(" / ")}\` | \`${plansAfter.posts.join(" / ")}\` |`);
    lines.push(`| works COUNT(*) | \`${plansBefore.worksCount.join(" / ")}\` | \`${plansAfter.worksCount.join(" / ")}\` |`);
    lines.push("");
    lines.push("## 4. 实测结果（单位：毫秒）");
    lines.push("");
    lines.push("### 4.1 works：`tech_stack LIKE '%Node%' ORDER BY created_at DESC LIMIT 20`");
    lines.push("");
    lines.push("| 阶段 | 次数 | 最小 | 平均 | 中位 | P95 | 最大 |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    lines.push(table("无索引", worksBefore));
    lines.push(table("有索引", worksAfter));
    lines.push("");
    lines.push(`- 中位耗时变化：${worksChange.summary}`);
    lines.push(`- 返回行数：${worksBefore.rows.length} / ${worksAfter.rows.length}；前后主键顺序一致：**${sameWorkRows ? "是" : "否"}**`);
    lines.push("");
    lines.push("### 4.2 posts：`tags LIKE '%后端%' ORDER BY published_at DESC LIMIT 20`");
    lines.push("");
    lines.push("| 阶段 | 次数 | 最小 | 平均 | 中位 | P95 | 最大 |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    lines.push(table("无索引", postsBefore));
    lines.push(table("有索引", postsAfter));
    lines.push("");
    lines.push(`- 中位耗时变化：${postsChange.summary}`);
    lines.push(`- 返回行数：${postsBefore.rows.length} / ${postsAfter.rows.length}；前后主键顺序一致：**${samePostRows ? "是" : "否"}**`);
    lines.push("");
    lines.push("### 4.3 对照：`SELECT COUNT(*) FROM works WHERE tech_stack LIKE '%Node%'`");
    lines.push("");
    lines.push("| 阶段 | 次数 | 最小 | 平均 | 中位 | P95 | 最大 |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    lines.push(table("无索引", countBefore));
    lines.push(table("有索引", countAfter));
    lines.push("");
    lines.push(`- 中位耗时变化：${countChange.summary}`);
    lines.push("");
    lines.push("## 5. 结论与边界");
    lines.push("");
    lines.push(`1. **works：**${worksConclusion}`);
    lines.push(`2. **posts：**${postsConclusion}`);
    lines.push(`3. **COUNT 对照：**${countChange.summary}。聚合计数仍要逐行判断 LIKE，索引不改变统计成本。`);
    lines.push("4. **原因解释：**`LIKE '%Node%'` 以通配符开头，B-tree 索引无法直接定位匹配行；这里的收益来自 `ORDER BY created_at DESC LIMIT 20` 能沿时间索引反向扫描并在凑够 20 行后提前停止。执行计划里若出现 `USING INDEX idx_works_created_at`，仍然是在索引扫描过程中逐行做 LIKE 过滤，并不是“索引让模糊查询变成精确定位”。");
    lines.push("5. **可复现性：**测试库由脚本每次重建，数据为确定性生成；原始每次耗时保存在下方折叠块中。");
    lines.push("6. **不代表生产高并发：**这是单进程、单机文件、同步 SQLite 查询的微基准，只说明该数据量与查询形态下的相对差异，不外推到线上 QPS 或大规模数据。");
    lines.push("");
    lines.push("### 索引清单（实测后）");
    lines.push("");
    lines.push("| 索引名 | 表 | SQL |");
    lines.push("| --- | --- | --- |");
    for (const row of indexed) {
      if (row.name.startsWith("sqlite_autoindex")) continue;
      lines.push(`| ${row.name} | ${row.tbl_name} | \`${String(row.sql).replace(/\|/g, "\\|")}\` |`);
    }
    lines.push("");
    lines.push("<details>");
    lines.push("<summary>原始每次耗时（毫秒）</summary>");
    lines.push("");
    lines.push("- works 无索引：" + worksBefore.raw.join(", "));
    lines.push("- works 有索引：" + worksAfter.raw.join(", "));
    lines.push("- posts 无索引：" + postsBefore.raw.join(", "));
    lines.push("- posts 有索引：" + postsAfter.raw.join(", "));
    lines.push("- COUNT 无索引：" + countBefore.raw.join(", "));
    lines.push("- COUNT 有索引：" + countAfter.raw.join(", "));
    lines.push("");
    lines.push("</details>");
    lines.push("");

    const outPath = path.resolve(__dirname, "..", "evidence", "bench-query.md");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, lines.join("\n"), "utf8");

    console.log(`[bench-query] wrote ${outPath}`);
    console.log(`[bench-query] works median: ${worksBefore.median} ms -> ${worksAfter.median} ms (${worksChange.summary})`);
    console.log(`[bench-query] posts median: ${postsBefore.median} ms -> ${postsAfter.median} ms (${postsChange.summary})`);
    console.log(`[bench-query] count median: ${countBefore.median} ms -> ${countAfter.median} ms`);
    console.log(`[bench-query] plans works: ${plansBefore.works.join(" / ")} => ${plansAfter.works.join(" / ")}`);
  } finally {
    db.close();
  }
}

if (require.main === module) main();
