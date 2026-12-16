#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 evidence/screenshots/raw/ 下的真实命令输出渲染成可截图的证据页（HTML）。
不修改、不筛选、不美化任何数据：终端区逐行转义真实输出，仅添加样式与换行。
用法：python scripts/capture-evidence-pages.py
"""
import html
import json
import math
import os
import re
import unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "evidence", "screenshots", "raw")
OUT = os.path.join(ROOT, "evidence", "screenshots", "html")
os.makedirs(OUT, exist_ok=True)

ITEMS = [
    # id, raw 文件, 标题, 副标题, 页面宽度, 终端字号
    ("21-docker-compose-ps", "21-docker-compose-ps.txt",
     "Docker Compose 三容器运行状态",
     "验收点：MySQL 8 + Redis 7 + API 三容器全部 Up (healthy) · 真实终端输出转录",
     1760, 16),
    ("22-mysql-tables-index-explain", "22-mysql-tables-index-explain.txt",
     "MySQL 表 / 索引 / EXPLAIN 执行计划",
     "验收点：5 张业务表；trips 含复合索引 idx_trips_route_depart(route_id, depart_at)；接口真实 SQL 走 range 扫描",
     1960, 16),
    ("23-api-health", "23-api-health.txt",
     "GET /api/health 健康检查响应",
     "验收点：HTTP 200，MySQL 8.0.46 / Redis / Ollama 三依赖状态与数据量统计（request_id 可追踪）",
     1500, 18),
    ("24-api-trips-cache", "24-api-trips-cache.txt",
     "GET /api/trips 两次请求：X-Cache MISS → HIT",
     "验收点：删除对应缓存 key 后，第 1 次回源 MISS 并回填 60s 缓存，第 2 次命中 Redis 返回 X-Cache: HIT",
     1500, 18),
    ("25-api-reservation", "25-api-reservation.txt",
     "POST /api/reservations 占座：201 成功 → 409 SEAT_TAKEN",
     "验收点：同一 user_id / trip_id / seat_no 重复提交，被事务内唯一约束拒绝并返回结构化错误",
     1500, 18),
    ("26-verify-mysql", "26-verify-mysql.txt",
     "npm run verify:mysql 验收 14/14 通过",
     "验收点：健康检查、线路、班次排序、缓存 HIT/BYPASS、参数校验、404、占座与冲突、真实 Ollama 调用、异常后存活",
     1640, 17),
    ("27-bench-mysql", "27-bench-mysql.txt",
     "npm run bench:mysql 优化闭环实测",
     "验收点：MySQL 复合索引 + Redis 缓存；全部数字由本次脚本实跑写入 evidence/mysql-redis-optimization.md",
     1500, 18),
    ("28-ollama-assistant-tip", "28-ollama-assistant-tip.txt",
     "Ollama 模型列表 + POST /api/assistant/tip 真实调用",
     "验收点：容器经 host.docker.internal:11434 调 qwen2.5:0.5b（/api/generate），返回 answer / latency_ms / next_trips",
     1500, 18),
    ("29-api-logs", "29-api-logs.txt",
     "API 访问日志（JSONL）+ 容器日志",
     "验收点：同一 request_id 贯穿 assistant_tip 与 request 两条日志；容器标准输出显示监听与连接状态",
     1500, 16),
    ("31-redis-breakdown", "31-redis-breakdown.txt",
     "Redis 热 key 击穿实测：无保护 vs single-flight",
     "验收点：删除热 key + 真实表锁放大并发窗口（100 并发 × 5 轮）；MySQL 实际执行 trips 查询 500 → 5（-99.0%），全部 HTTP 200 且返回 20 条",
     1500, 17),
    ("32-mysql-504", "32-mysql-504.txt",
     "MySQL 锁等待超时：修复前挂起 → 修复后 504 MYSQL_TIMEOUT",
     "验收点：真实 LOCK TABLES 阻塞下，修复前 2.5s 无响应；修复后 813ms 返回 504，解锁后服务恢复；端口不可达对照返回 503 MYSQL_UNAVAILABLE",
     1500, 17),
]

BG = "#eef2f7"

BASE_CSS = """
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: %(bg)s; }
body { font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; color: #0f172a; }
.page { width: %(width)spx; padding: 38px 40px 40px; }
.tag { display: inline-block; font: 600 13px/1 "Segoe UI", "Microsoft YaHei", sans-serif; letter-spacing: .08em;
       color: #0b5cad; background: #dbeafe; border: 1px solid #bfdbfe; padding: 8px 12px; border-radius: 999px; }
.tag.red { color: #92400e; background: #fef3c7; border-color: #fde68a; }
h1 { font-size: 30px; line-height: 1.25; margin: 14px 0 6px; letter-spacing: -.01em; }
.sub { margin: 0 0 18px; font-size: 15.5px; line-height: 1.6; color: #475569; }
.term { background: #0b1220; border: 1px solid #1e293b; border-radius: 14px; overflow: hidden;
        box-shadow: 0 18px 40px rgba(15,23,42,.16); }
.term-bar { display: flex; align-items: center; height: 44px; padding: 0 18px; background: #111c2e; border-bottom: 1px solid #1e293b; }
.dots { display: flex; gap: 8px; margin-right: 14px; }
.dots i { width: 12px; height: 12px; border-radius: 50%%; display: block; }
.dots i:nth-child(1) { background: #f87171; } .dots i:nth-child(2) { background: #fbbf24; } .dots i:nth-child(3) { background: #34d399; }
.term-title { font: 14px "Cascadia Mono", Consolas, monospace; color: #94a3b8; }
pre.term-body { margin: 0; padding: 22px 26px 26px; color: #dbe5f1; background: #0b1220;
    font-family: "Cascadia Mono", Consolas, "Microsoft YaHei", monospace; font-size: %(font)s; line-height: 1.58;
    white-space: pre-wrap; overflow-wrap: anywhere; }
pre.term-body .ln { display: block; min-height: 1em; }
.ln.cmd { color: #7ee787; font-weight: 700; }
.ln.comment { color: #9fb3c8; font-style: italic; }
.ln.pass { color: #56d364; }
.ln.fail { color: #ff7b72; font-weight: 700; }
.ln.ok { color: #56d364; }
.ln.warn { color: #f0a35e; }
.ln.hit { color: #67e8f9; font-weight: 700; }
.ln.dim { color: #8fa3b8; }
.ln.exitok { color: #3fb950; }
.ln.exitbad { color: #ff7b72; }
.footer { display: flex; justify-content: space-between; gap: 18px; margin-top: 14px; font-size: 13px; color: #64748b; }
.extra { margin-top: 16px; background: #ffffff; border: 1px solid #dbe3ee; border-radius: 14px; padding: 20px 24px 22px; box-shadow: 0 8px 22px rgba(15,23,42,.06); }
.extra h2 { margin: 0 0 12px; font-size: 17px; color: #0f172a; }
.extra .note { font-size: 13px; color: #64748b; margin-top: 10px; }
pre.light { margin: 0; padding: 16px 18px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px;
    font-family: "Cascadia Mono", Consolas, "Microsoft YaHei", monospace; font-size: 15.5px; line-height: 1.6; color: #1e293b;
    white-space: pre-wrap; overflow-wrap: anywhere; }
table.md { width: 100%%; border-collapse: collapse; font-size: 14.5px; margin: 6px 0 12px; }
table.md th, table.md td { border: 1px solid #dbe3ee; padding: 7px 10px; text-align: left; }
table.md th { background: #f1f5f9; font-weight: 700; }
table.md td.num, table.md th.num { text-align: right; font-variant-numeric: tabular-nums; }
.extra h3 { margin: 14px 0 6px; font-size: 15.5px; color: #1e3a8a; }
.extra p { margin: 6px 0; font-size: 14.5px; line-height: 1.65; color: #334155; }
.extra code { background: #eff6ff; color: #1d4ed8; padding: 1px 5px; border-radius: 4px; font-family: Consolas, monospace; font-size: 13.5px; }
"""

OVERVIEW_CSS = """
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #eef2f7; }
body { font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; color: #0f172a; }
.page { width: 1500px; padding: 38px 40px 42px; }
.tag { display: inline-block; font: 600 13px/1 "Segoe UI", "Microsoft YaHei", sans-serif; letter-spacing: .08em;
       color: #0b5cad; background: #dbeafe; border: 1px solid #bfdbfe; padding: 8px 12px; border-radius: 999px; }
h1 { font-size: 30px; line-height: 1.25; margin: 14px 0 6px; letter-spacing: -.01em; }
.sub { margin: 0 0 18px; font-size: 15.5px; line-height: 1.6; color: #475569; }
.stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 14px; }
.stat { background: #fff; border: 1px solid #dbe3ee; border-radius: 12px; padding: 14px 16px; box-shadow: 0 8px 22px rgba(15,23,42,.05); }
.stat b { display: block; font-size: 25px; line-height: 1.1; color: #0b3b8c; font-variant-numeric: tabular-nums; }
.stat span { display: block; font-size: 13px; color: #64748b; margin-top: 5px; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.card { background: #fff; border: 1px solid #dbe3ee; border-radius: 14px; padding: 16px 18px 18px; box-shadow: 0 8px 22px rgba(15,23,42,.06); margin-bottom: 14px; }
.card h2 { margin: 0 0 8px; font-size: 15px; color: #1e3a8a; letter-spacing: .01em; }
.card h2 + pre { margin-bottom: 14px; }
pre.code { margin: 0; padding: 13px 15px; background: #0b1220; color: #dbe5f1; border-radius: 10px;
    font-family: "Cascadia Mono", Consolas, "Microsoft YaHei", monospace; font-size: 14px; line-height: 1.55;
    white-space: pre-wrap; overflow-wrap: anywhere; }
pre.code .g { color: #7ee787; } pre.code .b { color: #79c0ff; } pre.code .y { color: #f0a35e; }
.foot { margin-top: 4px; font-size: 13px; color: #64748b; }
"""


def esc(s):
    return html.escape(s, quote=False)


def classify(line):
    if line.startswith("$ "):
        return "cmd"
    if line.startswith("# "):
        return "comment"
    if line.startswith("PASS "):
        return "pass"
    if line.startswith("FAIL "):
        return "fail"
    if line.startswith("[exit"):
        return "exitok" if "exit 0" in line or "exit1=0 exit2=0" in line else "exitbad"
    if line.startswith("HTTP/1.1 2"):
        return "ok"
    if line.startswith("HTTP/1.1 4") or line.startswith("HTTP/1.1 5"):
        return "warn"
    if "X-Cache: HIT" in line or '"cache":"hit"' in line or "[exit" in line:
        return "hit" if "HIT" in line or "hit" in line else ""
    if line.startswith("+---") or line.startswith("|"):
        return "dim"
    if line.startswith("(integer)") or line.startswith("60"):
        return "hit"
    return ""


def render_pre(text):
    out = []
    for line in text.split("\n"):
        cls = classify(line)
        c = f' class="ln {cls}"' if cls else ' class="ln"'
        out.append(f"<span{c}>{esc(line) if line else '&#8203;'}</span>")
    return "".join(out)


def text_height_px(text, font_px, avail_px, line_ratio=1.58):
    cw = font_px * 0.6
    lines = 0
    for line in text.split("\n"):
        w = 0.0
        for ch in line:
            eaw = unicodedata.east_asian_width(ch)
            w += font_px * (1.0 if eaw in ("W", "F") else 0.6)
        lines += max(1, math.ceil(w / avail_px)) if w > 0 else 1
    return lines * font_px * line_ratio


def build_item(item):
    sid, rawfile, title, subtitle, width, font = item
    text = open(os.path.join(RAW, rawfile), encoding="utf-8").read().rstrip("\n")
    avail = width - 80 - 2 - 52
    body_h = text_height_px(text, font, avail - 2)
    est = 38 + 30 + 46 + 26 + 44 + 22 + body_h + 26 + 20 + 14 + 24 + 40
    extras_html = ""
    if sid == "23-api-health":
        pretty = open(os.path.join(RAW, "23-api-health.pretty.json"), encoding="utf-8").read()
        extras_html += (
            '<div class="extra"><h2>同一响应体的格式化展示（python -m json.tool，未改动字段与数值）</h2>'
            f'<pre class="light">{esc(pretty)}</pre>'
            '<div class="note">源文件：evidence/screenshots/raw/23-api-health.pretty.json</div></div>'
        )
        est += 60 + 26 + text_height_px(pretty, 15.5, width - 80 - 48 - 36) + 70
    if sid == "27-bench-mysql":
        md_path = os.path.join(ROOT, "evidence", "mysql-redis-optimization.md")
        md = open(md_path, encoding="utf-8").read()
        m = re.search(r"(## 4\..*?)(?=\n## 5\.)", md, flags=re.S)
        sec = (m.group(1) if m else "").strip() + "\n"
        open(os.path.join(RAW, "27-optimization-section4.md"), "w", encoding="utf-8").write(sec)
        extras_html += (
            '<div class="extra"><h2>对应 evidence/mysql-redis-optimization.md 第 4 节（本次 bench 脚本自动写入）</h2>'
            + md_tables_to_html(sec) + '</div>'
        )
        est += 60 + 40 + len(sec.splitlines()) * 40 + 60
    if sid == "28-ollama-assistant-tip":
        pretty = open(os.path.join(RAW, "28-assistant-tip.pretty.json"), encoding="utf-8").read()
        extras_html += (
            '<div class="extra"><h2>同一响应体的格式化展示（python -m json.tool，未改动字段与数值）</h2>'
            f'<pre class="light">{esc(pretty)}</pre>'
            '<div class="note">源文件：evidence/screenshots/raw/28-assistant-tip.pretty.json</div></div>'
        )
        est += 60 + 26 + text_height_px(pretty, 15.5, width - 80 - 48 - 36) + 70
    if sid == "31-redis-breakdown":
        md_path = os.path.join(ROOT, "evidence", "redis-breakdown.md")
        md = open(md_path, encoding="utf-8").read()
        m = re.search(r"(## 2\. 结果总表.*?)(?=\n## 3\.)", md, flags=re.S)
        sec = (m.group(1) if m else "").strip() + "\n"
        extras_html += (
            '<div class="extra"><h2>对应 evidence/redis-breakdown.md 第 2 节（本次脚本自动写入）</h2>'
            + md_tables_to_html(sec) +
            '<div class="note">原始数据：evidence/screenshots/raw/31-redis-breakdown.txt；复现：npm run bench:redis。</div></div>'
        )
        est += 60 + 40 + len(sec.splitlines()) * 44 + 60
    if sid == "32-mysql-504":
        md_path = os.path.join(ROOT, "evidence", "mysql-timeout-504.md")
        md = open(md_path, encoding="utf-8").read()
        m = re.search(r"(## 2\. 修复前 / 修复后 / 对照结果.*?)(?=\n## 3\.)", md, flags=re.S)
        sec = (m.group(1) if m else "").strip() + "\n"
        extras_html += (
            '<div class="extra"><h2>对应 evidence/mysql-timeout-504.md 第 2 节（本次脚本自动写入）</h2>'
            + md_tables_to_html(sec) +
            '<div class="note">原始数据：evidence/screenshots/raw/32-mysql-504.txt；复现：npm run incident:mysql。</div></div>'
        )
        est += 60 + 40 + len(sec.splitlines()) * 44 + 60

    page = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>{esc(sid)}</title>
<style>{BASE_CSS % {"bg": BG, "width": width, "font": f"{font}px"}}</style></head>
<body><div class="page">
  <div class="tag">真实命令输出转录 · 2026-12-16 · {esc(sid)}</div>
  <h1>{esc(title)}</h1>
  <div class="sub">{esc(subtitle)}</div>
  <div class="term">
    <div class="term-bar"><div class="dots"><i></i><i></i><i></i></div>
      <div class="term-title">bash — zhanglv-portfolio / {esc(rawfile)}</div></div>
    <pre class="term-body">{render_pre(text)}</pre>
  </div>
  <div class="footer"><span>原始文本：evidence/screenshots/raw/{esc(rawfile)}</span><span>截图文件：evidence/screenshots/{esc(sid)}.png（未修改真实输出，仅做排版与换行）</span></div>
  {extras_html}
</div></body></html>"""
    out_path = os.path.join(OUT, sid + ".html")
    open(out_path, "w", encoding="utf-8").write(page)
    return out_path, est, width


def md_inline(s):
    s = esc(s)
    s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
    return s


def md_tables_to_html(sec):
    out, i = [], 0
    lines = sec.splitlines()
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("### "):
            out.append(f"<h3>{md_inline(ln[4:])}</h3>")
            i += 1
            continue
        if ln.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                rows.append(cells)
                i += 1
            html_rows = []
            for ri, cells in enumerate(rows):
                if set("".join(cells)) <= set("-: "):
                    continue
                tag = "th" if ri == 0 else "td"
                tds = ""
                for c in cells:
                    probe = c.replace(",", "").replace(".", "", 1).replace("-", "", 1).replace("%", "").replace("×", "").replace("+", "").replace(" ", "")
                    num = ' class="num"' if probe.isdigit() else ""
                    tds += f"<{tag}{num}>{md_inline(c)}</{tag}>"
                html_rows.append(f"<tr>{tds}</tr>")
            out.append('<table class="md">' + "".join(html_rows) + "</table>")
            continue
        if ln.startswith("- "):
            out.append(f"<p>• {md_inline(ln[2:])}</p>")
            i += 1
            continue
        if ln.strip() == "" or ln.startswith("## "):
            i += 1
            continue
        out.append(f"<p>{md_inline(ln)}</p>")
        i += 1
    return "\n".join(out)


def block_between(text, start_marker, end_marker=None):
    lines = text.splitlines()
    out, on = [], False
    for ln in lines:
        if ln == start_marker:
            on = True
            continue
        if on and end_marker and ln == end_marker:
            break
        if on and not end_marker and ln.startswith("$ "):
            break
        if on:
            out.append(ln)
    while out and not out[0].strip():
        out.pop(0)
    while out and not out[-1].strip():
        out.pop()
    return "\n".join(out)


def build_overview():
    facts = open(os.path.join(RAW, "30-code-overview-facts.txt"), encoding="utf-8").read()
    services = block_between(facts, "$ docker compose config --services")
    routes = block_between(facts, '$ grep -n "^app\\.\\(get\\|post\\)" mysql-api/server.js')
    tree = block_between(facts, "$ find mysql-api scripts tests -maxdepth 3 -type f | sort")
    scripts = block_between(facts, "$ node -e \"console.log(require('./package.json').scripts)\"")
    health = json.loads(open(os.path.join(RAW, "23-api-health.pretty.json"), encoding="utf-8").read())
    counts = health["db"]["counts"]
    schema = open(os.path.join(ROOT, "mysql-api", "sql", "01_schema.sql"), encoding="utf-8").read()
    tables = sorted(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", schema))
    indexes = open(os.path.join(ROOT, "mysql-api", "sql", "03_indexes.sql"), encoding="utf-8").read().strip()
    n_routes = len([l for l in routes.splitlines() if l.strip()])

    def color_routes(t):
        out = []
        for ln in t.splitlines():
            m = re.match(r"(\d+):(app\.(?:get|post)\('([^']+)')", ln)
            if m:
                out.append(f'<span class="g">{esc(m.group(1) + ":" + m.group(2))}</span>{esc(ln[m.end():])}')
            else:
                out.append(esc(ln))
        return "\n".join(out)

    stats = [
        (f"{len(tables)} 张", "业务表（users / shuttle_routes / trips / reservations / crowd_reports）"),
        (f"{n_routes} 个", "REST 接口（健康检查、线路、班次、占座、AI 候车建议）"),
        ("3 个", "Docker Compose 服务（mysql / redis / api，均为 healthy）"),
        (f"{counts['trips']:,}", f"合成班次数据（routes {counts['routes']}，reservations {counts['reservations']}）"),
    ]
    stat_html = "".join(f'<div class="stat"><b>{esc(a)}</b><span>{esc(b)}</span></div>' for a, b in stats)
    page = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>30-code-overview</title>
<style>{OVERVIEW_CSS}</style></head>
<body><div class="page">
  <div class="tag">项目 / 代码总览 · 内容取自真实文件与命令输出</div>
  <h1>项目/代码总览：静态作品集 + MySQL / Redis 业务后端</h1>
  <div class="sub">zhanglv-portfolio · Node 22 + Express 4 + mysql2 + redis · Docker Compose 三容器（MySQL 8 / Redis 7 / API）· 数据来自 2026-12-16 本机实测</div>
  <div class="stats">{stat_html}</div>
  <div class="grid">
    <div>
      <div class="card">
        <h2>容器与服务：docker compose config --services</h2>
        <pre class="code">{esc(services)}</pre>
        <h2>项目关键文件：find mysql-api scripts tests -maxdepth 3 -type f</h2>
        <pre class="code">{esc(tree)}</pre>
      </div>
      <div class="card">
        <h2>npm scripts：package.json</h2>
        <pre class="code">{esc(scripts)}</pre>
      </div>
    </div>
    <div>
      <div class="card">
        <h2>业务接口：grep -n "app.get|app.post" mysql-api/server.js</h2>
        <pre class="code">{color_routes(routes)}</pre>
      </div>
      <div class="card">
        <h2>索引 DDL：mysql-api/sql/03_indexes.sql（原文）</h2>
        <pre class="code">{esc(indexes)}</pre>
      </div>
    </div>
  </div>
  <div class="foot">原始命令输出：evidence/screenshots/raw/30-code-overview-facts.txt · 健康检查数据：raw/23-api-health.pretty.json · 页面仅排版真实文本，未新增或修改任何内容。</div>
</div></body></html>"""
    out = os.path.join(OUT, "30-code-overview.html")
    open(out, "w", encoding="utf-8").write(page)
    return out, 1500


if __name__ == "__main__":
    for item in ITEMS:
        path, est, width = build_item(item)
        print(json.dumps({"html": os.path.relpath(path, ROOT), "width": width, "est_height": int(est)}, ensure_ascii=False))
    path, width = build_overview()
    print(json.dumps({"html": os.path.relpath(path, ROOT), "width": width, "est_height": 1250}, ensure_ascii=False))
