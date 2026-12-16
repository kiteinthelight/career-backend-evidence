# 人工截图清单（evidence/screenshots）

> **2026-12-16 更新**：`21`–`30` 与 `15`、`16` 已按用户要求自动执行并生成；随后补齐 `31-redis-breakdown.png`（Redis 热 key 击穿实测）与 `32-mysql-504.png`（MySQL 锁等待 504 实测）。真实命令输出 → HTML 原样转录 → 无头 Edge 截图；证书照片等比压缩裁剪。逐项关键输出与 PPT 可用性见 **`acceptance-2026-12-16.md`**，并已导出为 Excel 工作簿 **`acceptance-2026-12-16.xlsx`**（4 个工作表，方便直接放进 PPT）；原始输出见 `raw/`。下文 `01`–`14` 为第一阶段 SQLite 站点的历史清单（其中 12/13/14 的“未实测”现在在 MySQL/Redis 阶段已有对应实测：见 21、26、28）。

> 说明：仓库不包含任何伪造截图或合成数据图。需要截图的项均标注了「要截什么、怎么得到、文件名、对应报告哪条证据」。
> 建议统一保存为 PNG（宽度 ≥ 1280px，终端/浏览器缩放 100%），文件名使用下方英文小写命名，放在本目录。
> 截图属于**可选交付**：即使不补图，`evidence/` 中的脚本输出与 JSON/日志文本也已是可复现证据。

## 1. 命名与用途总表

| 文件名 | 截图内容 | 获取方式（真实执行） | 用于证明 | 状态 |
| --- | --- | --- | --- | --- |
| `01-home.png` | 站点首页（静态托管） | 终端 A 运行 `npm start`，浏览器打开 `http://localhost:3000/` | 保留原站点结构与视觉；后端同源托管可用 | 待人工截图 |
| `02-works-backend-card.png` | 作品页第一张「纸鸢作品集 · 可选后端增强」卡片 | 浏览器打开 `http://localhost:3000/works.html` | 技术写作/作品索引补齐 | 待人工截图 |
| `03-writing-list.png` | 文章列表（10 NOTES · 5 PUBLISHED）与置顶新文章 | 浏览器打开 `http://localhost:3000/writing.html` | 新增文章入口可点击 | 待人工截图 |
| `04-post-static-to-backend.png` | 新文章页《从静态站点到可选后端》 | 在 `writing.html` 点击置顶卡片打开 `posts/2026-12-static-site-to-backend-api.html` | 新增文章可在浏览器正常打开、样式未破坏 | 待人工截图 |
| `05-ai-debug-fallback.png` | AI 调试面板：优先走 `/api/ai/debug` 时的 loading 与结构化降级提示（错误码 + `REQ req_...`） | 打开 `http://localhost:3000/?debug=1`，上传一张小图并发送；保持 Ollama 未启动即可看到 503 降级 | 前端降级提示、请求 ID 展示、不挂起 | 待人工截图（本机未启动 Ollama 时应看到 503 降级） |
| `06-api-health.png` | `curl http://localhost:3000/api/health` 的 JSON（含 `db`、`ollama`、`request_id`） | 终端执行 `curl -s http://localhost:3000/api/health` | 验收标准 2；Ollama 不可达时 `status:"degraded"` | 待人工截图 |
| `07-verify-16-pass.png` | `npm run verify` 16 项 PASS 输出 | 终端执行 `npm run verify` | 验收 16/16 与 `evidence/verification.md` 对应 | 待人工截图 |
| `08-bench-query.png` | 索引前后对比结果（中位 1.142 → 0.119 ms 等） | 终端执行 `npm run bench:query`，截末尾结果表 | SQLite 索引实测；`evidence/bench-query.md` | 待人工截图 |
| `09-bench-api.png` | 压测结果表（QPS 1175.1 / P95 10.27 ms / 错误率 0%） | 服务运行中执行 `npm run bench:api`，截吞吐表 | 接口压测（本机回环） | 待人工截图 |
| `10-incident-log.png` | `npm run incident` 末尾输出 + `server/logs/app.log` 中同 `request_id` 的 `ai_debug_degraded` / `request` 行 | 先 `npm run incident`，再 `tail -n 20 server/logs/app.log`（PowerShell：`Get-Content server\logs\app.log -Tail 20`） | 超时复盘：504 与日志/`debug_logs` 可对应 | 待人工截图 |
| `11-debug-logs-redacted.png` | `curl "http://localhost:3000/api/debug/logs?limit=5"`，可见 `[邮箱已脱敏]` 等 | 发送带邮箱/手机号的测试 prompt 后执行 curl | 脱敏与调试日志可查询 | 待人工截图 |
| `12-docker-run.png` | `docker build` 与 `docker compose up -d` 后 `docker compose ps` 为 `Up (healthy)` | 在**已安装 Docker** 的机器按 `evidence/deployment.md` §3 执行 | 容器化（当前未实测，需补图） | **未实测，待人工** |
| `13-online-deploy.png` | 线上 `/api/health` 或站点首页 + 地址栏 | 部署到 Render / Railway / Fly.io / GitHub Pages 后访问对应 URL | 线上部署（当前未实测） | **未实测，待人工** |
| `14-ollama-success.png` | 真实 Ollama 模型成功回复 + `POST /api/ai/debug` 返回 200、`debug_logs.status=success` | 安装并启动 Ollama，`ollama pull llava`（约 4.7GB）或 `moondream`，然后执行 `evidence/api.md` 中的成功示例请求 | 真实模型成功路径（当前未实测） | **未实测，待人工** |
| `15-award-chuanzhibei.jpg` | 传智杯省赛优秀奖证书照片/扫描件 | 本人提供；注意遮挡身份证号等隐私信息 | 职规赛奖项佐证 | 已生成（2026-12-16，自动等比压缩；无身份证号等需遮挡项） |
| `16-award-career-planning.jpg` | 院职规赛三等奖证书照片/扫描件 | 本人提供；注意遮挡隐私信息 | 职规赛奖项佐证 | 已生成（2026-12-16，自动等比压缩；无身份证号等需遮挡项） |

## 2. 推荐截图顺序（10 分钟可补完本地项）

```bash
# 终端 A
npm start

# 终端 B（按顺序执行并截图）
curl -s http://localhost:3000/api/health
npm run verify
npm run bench:query
npm run bench:api
npm run incident
tail -n 20 server/logs/app.log
```

然后浏览器依次打开并截图：

1. `http://localhost:3000/` → `01-home.png`
2. `http://localhost:3000/works.html` → `02-works-backend-card.png`
3. `http://localhost:3000/writing.html` → `03-writing-list.png`
4. 点击置顶文章 → `04-post-static-to-backend.png`
5. `http://localhost:3000/?debug=1`，上传小图发送（Ollama 未启动）→ `05-ai-debug-fallback.png`

## 3. 隐私与真实性注意事项

- 证书截图请遮挡身份证号、家庭住址等无关个人信息；只保留姓名、赛项、奖项级别、日期等可核验字段。
- 截图中的时间、`request_id`、毫秒数应是本次运行真实值，不要用修图软件改数字；如重跑脚本数值变化，报告文字以最新 `evidence/*.md` 为准。
- 未实际执行的项（Docker、线上部署、真实 Ollama 成功回复）**不要**用示意图冒充截图；补测前保留“未实测”标注。
- 页面中的 GitHub 地址、邮箱、微信号目前是占位符；补真实信息后再截图，避免把 `your@email.com` 之类占位截进最终报告。


## 4. 2026-12-16 自动生成截图（21–32、15、16）

| 文件 | 内容 | 状态 | 原始输出 |
| --- | --- | --- | --- |
| `21-docker-compose-ps.png` | MySQL / Redis / API 三容器 `Up (healthy)` | 成功 | `raw/21-docker-compose-ps.txt` |
| `22-mysql-tables-index-explain.png` | `SHOW TABLES`、`SHOW INDEX FROM trips`、真实 SQL 的 `EXPLAIN` | 成功 | `raw/22-mysql-tables-index-explain.txt` |
| `23-api-health.png` | `GET /api/health` 200 与 pretty JSON | 成功 | `raw/23-api-health.txt`、`23-api-health.pretty.json` |
| `24-api-trips-cache.png` | 两次请求：MISS → HIT（含完整响应体） | 成功 | `raw/24-api-trips-cache.txt` |
| `25-api-reservation.png` | POST 占座：201 → 409 `SEAT_TAKEN` | 成功 | `raw/25-api-reservation.txt` |
| `26-verify-mysql.png` | `npm run verify:mysql` 14/14 | 成功 | `raw/26-verify-mysql.txt` |
| `27-bench-mysql.png` | `npm run bench:mysql` 输出 + §4 指标表 | 成功 | `raw/27-bench-mysql.txt`、`27-optimization-section4.md` |
| `28-ollama-assistant-tip.png` | `ollama list` + 真实调用成功 200 | 成功 | `raw/28-ollama-assistant-tip.txt`、`28-assistant-tip.pretty.json` |
| `29-api-logs.png` | 容器日志 + JSONL `app.log` 末 10 行（同 request_id 对应 28） | 成功 | `raw/29-api-logs.txt`、`29-app-log-last10.log` |
| `30-code-overview.png` | 项目/代码总览（真实文件与命令输出） | 成功 | `raw/30-code-overview-facts.txt` |
| `31-redis-breakdown.png` | Redis 热 key 击穿实测：无保护 vs 单飞保护（500→5 次 DB 查询） | 成功（1500×2582，356 KB） | `raw/31-redis-breakdown.txt`（对应 `evidence/redis-breakdown.md`） |
| `32-mysql-504.png` | MySQL 表锁阻塞：修复前挂起 → 修复后 504 `MYSQL_TIMEOUT` | 成功（1500×2240，293 KB） | `raw/32-mysql-504.txt`（对应 `evidence/mysql-timeout-504.md`） |
| `15-award-chuanzhibei.jpg` | 传智杯省赛优秀奖证书 | 成功（1600×1131，299 KB） | `raw/15-16-award-processing.json` |
| `16-award-career-planning.jpg` | 院职规赛三等奖证书 | 成功（1600×1140，638 KB） | 同上 |

- 页面源文件：`html/*.html`（可用 `python scripts/capture-evidence-pages.py` 用最新 raw 重新生成）。
- 详细验收表（证据说明、真实关键输出、PPT 可用性、隐私核对、异常与处理）：`acceptance-2026-12-16.md`。
- Excel 版验收表：`acceptance-2026-12-16.xlsx`（工作表：`验收总表`、`Redis击穿实测`、`MySQL504实测`、`PPT配图索引`、`k6长时压测`；变化率列为公式计算，可直接复制图表/表格进 PPT）。复现：`npm run bench:redis`、`npm run incident:mysql`、`npm run bench:k6`，再按 `scripts/capture-evidence-pages.py` 重新生成 `31`/`32` 页面截图。
- k6 长时压测与 Redis 分布式锁证据（无新增截图，表格/原始输出直出）：`../k6-breakdown-loadtest.md`、`../redis-distributed-lock-design.md`、`../raw/k6-*.stdout.txt`、`../raw/k6-*.summary.json`。
- 分布式锁故障边界补测（2026-12-16，无新增截图，文档/JSON 直出）：`../redis-lock-failover.md`（主从切换：基线 1 次回源 / 复制断链窗口内主库故障 2 次 / 锁已复制切换存活）、`../redlock-verification.md`（Redlock 3 节点：3/3、2/3 存活 1 次回源；1/3 降级 2 次回源）、`../raw/redis-lock-failover.json`、`../raw/redlock-verification.json`；团队一页纸 `../../materials/redis-lock-one-pager.pdf`。
