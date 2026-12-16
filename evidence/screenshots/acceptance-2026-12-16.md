# 截图验收表（2026-12-16，MySQL 8 + Redis 7 业务后端）

- 执行时间：2026-12-16 02:43–03:07（GMT+8；21–30 于 02:43–02:50，31/32 实测与截图于 03:01–03:03，Excel 导出于 03:07）
- 保存目录：`evidence/screenshots/`
- 生成方式：所有命令真实执行；原始 stdout/stderr 原样保存在 `evidence/screenshots/raw/`。`21`–`30` 由 `scripts/capture-evidence-pages.py` 将原始输出逐行转义渲染为终端/证据页（`evidence/screenshots/html/*.html`），再用本机无头 Edge（`msedge.exe --headless=new`，device-scale-factor=1）截图；只做语法着色与自动换行，**未改动任何字段、数值、状态码或时间戳**。`15`、`16` 由 Pillow 等比压缩/裁剪真实证书照片。
- 复现：先 `docker compose up -d --build`，再依次执行 `evidence/evidence-checklist-2026-12-16.md` §1 的命令；重新生成页面可运行 `python scripts/capture-evidence-pages.py` 后用浏览器/无头 Edge 截图。
- **Excel 版（方便直接放进 PPT）**：`evidence/screenshots/acceptance-2026-12-16.xlsx`，共 4 个工作表：`验收总表`（14 行完整验收表）、`Redis击穿实测`（指标对比 + 逐轮明细，变化列为公式计算）、`MySQL504实测`（三场景对照 + 同 request_id 日志）、`PPT配图索引`（8 条配图/裁切建议）。数据均取自 `evidence/` 与 `raw/` 的真实输出，由表格引擎写入并完成公式校验。

## 1. 验收总表

| 编号 | 文件名（尺寸/大小） | 对应证据说明 | 真实关键输出摘要（原文摘录） | 是否可直接放进成长赛道 PPT |
| --- | --- | --- | --- | --- |
| 21 | `21-docker-compose-ps.png`（1760×515，85 KB） | 三容器 `Up (healthy)`：mysql / redis / api | `zhanglv-api Up 11 minutes (healthy) 0.0.0.0:3001->3001/tcp`；`zhanglv-mysql Up 16 minutes (healthy) 0.0.0.0:3307->3306/tcp`；`zhanglv-redis Up 16 minutes (healthy) 0.0.0.0:6380->6379/tcp`；`[exit 0]` | **可直接**（一行三容器状态清晰） |
| 22 | `22-mysql-tables-index-explain.png`（1960×1046，160 KB） | 5 张业务表、trips 索引、真实 `/api/trips` SQL 的 `EXPLAIN` | `SHOW TABLES`：crowd_reports / reservations / shuttle_routes / trips / users；`idx_trips_route_depart`（route_id, depart_at）；`EXPLAIN`：r 表 `const PRIMARY`，t 表 `type=range, key=idx_trips_route_depart, rows=60, Extra=Using index condition` | **可直接**（16px 等宽；较宽，建议全宽或裁 SHOW INDEX + EXPLAIN 两段） |
| 23 | `23-api-health.png`（1500×1877，220 KB） | `GET /api/health` HTTP 200 与三依赖状态 | `HTTP/1.1 200 OK`、`X-Request-Id: req_de3ca71c6157`；JSON：`status:"ok"`、db `8.0.46`、`counts:{trips:240000,routes:50,reservations:20004}`、redis `latency_ms:0.3`、ollama `reachable qwen2.5:0.5b latency_ms:9.5`；下方为同一响应体 `json.tool` 格式化 | **可直接**（整图偏长，建议裁响应头/关键字段与下方 pretty JSON；注：20004 为 25/26 写入前快照，最终复测为 20006） |
| 24 | `24-api-trips-cache.png`（1500×2585，706 KB） | 同一接口连续两次：第 1 次 `X-Cache: MISS` 回源并回填 60s，第 2 次 `X-Cache: HIT` | 前置 `SCAN` 为空、`DEL` 返回 `0`；第 1 次 `HTTP/1.1 200`、`req_0a67586bcc44`、`X-Cache: MISS`、`meta.cache:"miss"`；第 2 次 `HTTP/1.1 200`、`req_292bb1127e26`、`X-Cache: HIT`、`meta.cache:"hit"`、`db_ms:1.08`、`cache_key:"trips:7:2026-12-20:20"`；两次均 `count:20` 按 `depart_at` 升序、`[exit1=0 exit2=0]` | **存档用完整图**（高 2585px 不适合整张贴）；PPT 建议裁成两段：第 1 次 MISS 响应头 + 第 2 次 HIT 响应头 |
| 25 | `25-api-reservation.png`（1500×1732，274 KB） | 同一座位重复占座：第 1 次 201，第 2 次 409 `SEAT_TAKEN` | 前置：trip 29041 `capacity 45 / scheduled`、seat 45 占用数 `0`；第 1 次 `HTTP/1.1 201 Created`、`req_15aa2a68bf12`、`{"ok":true,...,"id":20016,"seat_no":45,"status":"booked","created_at":"2026-12-16 02:44:53"}`；第 2 次 `HTTP/1.1 409 Conflict`、`req_1f0cc475d966`、`code:"SEAT_TAKEN","message":"班次 29041 的座位 45 已被占用"` | **可直接**（事务 + 唯一约束前后对比完整） |
| 26 | `26-verify-mysql.png`（1640×983，210 KB） | `npm run verify:mysql` 完整 14 项 PASS | 14 行 `PASS`（health、routes、trips 排序、缓存 HIT、BYPASS、limit=999→400、route_id=abc→400、未知 API→404、占座 201、重复 409、不存在用户 404/409、不存在线路 404、真实 Ollama `latency_ms=4265.8`、异常后 `/api/health` 200）；末行 `[verify:mysql] wrote ...\evidence\verification-mysql.md (14/14 passed)`、`[exit 0]` | **可直接**（一页完整证明） |
| 27 | `27-bench-mysql.png`（1500×2133，225 KB） | `npm run bench:mysql` 输出 + `mysql-redis-optimization.md` §4 指标表 | JSON：`sql_median_ms {before:3.112, after:0.746}`、`http_median_ms {before_no_index:4.766, after_index_no_cache:2.038, redis_hit:1.276}`、`cache {hits:120, misses:0, first_ms:3.17, first_cache:"MISS"}`、`errors {http_before:0, http_after:0, http_cache:0}`；§4.1 SQL 中位 3.112→0.746 ms（-76.0%，约 4.17×）；§4.2 HTTP 中位 4.766→2.038→1.276 ms（-57.2%，再 -37.4%）；每阶段 120 样本 0 错误 | **可直接**（终端 + 两张表同页）；PPT 建议裁 §4.1/§4.2 表格或终端 JSON 区放大 |
| 28 | `28-ollama-assistant-tip.png`（1500×2522，320 KB） | `ollama list` + `POST /api/assistant/tip` 真实调用成功 | `qwen2.5:0.5b 397 MB`；`HTTP/1.1 200 OK`、`req_860d9ae7526c`；`model:"qwen2.5:0.5b","answer":"博文楼摆渡的出发时间是06:30。","latency_ms":4634.1`、`context.next_trips` 5 条（29041–29045）、`fallback:null`；下方为同一响应体格式化 JSON | **可直接**（整图偏长；PPT 建议裁 `ollama list` + 响应 JSON 中 `answer/latency_ms/next_trips` 区域） |
| 29 | `29-api-logs.png`（1500×1223，208 KB） | 容器日志 + `mysql-api/logs/app.log` JSONL 末 10 行 | `docker compose logs`：`[mysql-api] listening on http://0.0.0.0:3001 (mysql=mysql:3306/zhanglv, redis_connected=true)`；`app.log`：`assistant_tip req_860d9ae7526c ok=true model=qwen2.5:0.5b latency_ms=4634.1` 与 `request POST /api/assistant/tip req_860d9ae7526c status=200 duration_ms=4636.18` 同 request_id 对应 28 | **可直接**（与 28 的 `req_860d9ae7526c` 形成链路证据） |
| 30 | `30-code-overview.png`（1500×1451，246 KB） | 项目/代码总览证据页（真实命令输出与文件） | `docker compose config --services`：mysql/redis/api；`grep "^app\.\(get\|post\)"` 5 条路由（/api/health、/api/routes、/api/trips、/api/reservations、/api/assistant/tip）；`03_indexes.sql` 3 条复合索引原文；`find mysql-api scripts tests` 文件清单；`package.json` scripts 全文；统计 5 张表 / 5 接口 / 3 容器 / 240,000 班次 | **可直接**（工程总览页，适合作为“我做了什么”的架构/模块配图） |
| 31 | `31-redis-breakdown.png`（1500×2582，356 KB） | Redis 热 key 击穿实测：无保护 vs 单飞保护（single-flight） | `npm run bench:redis`：每轮 DEL `trips:7:2026-12-20:20` + 真实 `LOCK TABLES trips WRITE, shuttle_routes READ` 保持 800ms 放大并发窗口；100 并发 × 5 轮 = 500 请求/模式。无保护：`X-Cache {"MISS":500}`，MySQL `general_log` 实际 trips 查询 **500** 次，中位 838.14ms / P95 858.15ms；单飞保护：`{"MISS":5,"COALESCED":495}`，DB 查询 **5** 次（-99.0%），中位 824.25ms / P95 835.76ms（-1.7% / -2.6%）；两种模式全部 200、20 条、request_id 唯一；`pass:true` | **可直接**（终端 JSON + 结果总表；PPT 建议裁 §2 结果总表 + 关键行） |
| 32 | `32-mysql-504.png`（1500×2240，293 KB） | MySQL 锁等待超时：修复前挂起 → 修复后 504 MYSQL_TIMEOUT | `npm run incident:mysql`：真实表锁阻塞下，修复前（`MYSQL_QUERY_TIMEOUT_MS=0`）客户端 2511.4ms `TimeoutError` 未收到响应，解锁后 `/api/health` 200；修复后（800ms）**813.1ms 返回 HTTP 504 / `MYSQL_TIMEOUT`**（`request_id=req_992fefaf48cc`，`details.timeout_ms=800`，`driver_code=PROTOCOL_SEQUENCE_TIMEOUT`），同 request_id 两条日志均 status 504；解锁后 health 200，正常 trips 200 / 4.5ms / 20 条；对照 MySQL 端口不可达 4.5ms 返回 503 `MYSQL_UNAVAILABLE`；`pass:true` | **可直接**（终端摘要 + 修复前后对照表；PPT 建议裁 §2 三行对照表） |
| 15 | `15-award-chuanzhibei.jpg`（1600×1131，299 KB） | 传智杯省赛优秀奖证书（本人提供照片） | 源图 3508×2480；完整保留白底证书与四周框线；等比压缩为 1600 宽、JPEG q88；肉眼可见：`闽南师范大学 <姓名已隐去>`、`2026年度全国大学生计算机应用能力与数字素养大赛，暨第九届传智杯全国大学生数智创新与AI应用大赛`、`程序设计挑战赛B组省赛：优秀奖`、指导老师 <指导老师姓名已隐去>、证书编号 <证书编号已隐去> | **可直接**（证书清晰；建议并排或作奖项页配图） |
| 16 | `16-award-career-planning.jpg`（1600×1140，638 KB） | 院职规赛三等奖证书（本人提供照片） | 源图 4352×3119；裁掉四周桌面黑边（左61/上56/右26/下25 px）后等比压缩为 1600 宽、JPEG q86，不调色不修图；可见：`<姓名已隐去> 同学：在闽南师范大学计算机学院 2026 年大学生职业规划大赛中，荣获：三等奖`、落款 `共青团闽南师范大学计算机学院委员会 二〇二六年十一月` | **可直接**（证书完整无遮挡；手机拍摄原图略暗属真实照片） |

## 2. 隐私与真实性核对

- **隐私检查**：逐张查看 15、16，未发现身份证号、手机号、学号、银行卡、家庭住址等需要遮挡的信息。证书上的姓名（<姓名已隐去>）、学院、奖项、日期、指导老师/证书编号为获奖主体与核验信息，未遮挡（遮挡姓名会使证书失去本人佐证作用）；如仍需遮挡姓名，可指定区域后重做。处理参数与源文件哈希记录在 `raw/15-16-award-processing.json`。
- **公开版脱敏说明（2026-12-16）**：公开仓库已隐去证书上的真实姓名、指导老师姓名与证书编号（分别替换为 `<姓名已隐去>`、`<指导老师姓名已隐去>`、`<证书编号已隐去>`），并移除了证书原图 `15`/`16`、验收 Excel `acceptance-2026-12-16.xlsx` 与 `raw/15-16-award-processing.json`；本机用户目录路径已替换为 `<LOCAL_USER>`。文中出现的 `zhanglv_pass` 仅为**仅本地演示**的默认口令，不是真实凭据。
- **未美化数据**：27 中两张指标表直接取自 `bench` 刚刚写入的 `evidence/mysql-redis-optimization.md` §4（原件副本 `raw/27-optimization-section4.md`）；23、28 的格式化 JSON 仅由 `python -m json.tool`/`json.dumps` 缩进，字段与数值与原始 `curl -i` 输出一致；未修改任何时间戳、request_id、毫秒数或 HTTP 状态码。
- **状态快照差异说明**：`reservations` 计数在 23 中为 20004，25 新增 1 条（id=20016），26 的验证脚本又写入若干测试预约并在末尾清理部分数据，最终为 20006；`26` 中 `reservation_id=20021` 与 `seat_no=33` 正是 26 本次运行写入，不是笔误。
- **数据边界**：单机 Docker Desktop 回环（MySQL 8.0.46 / Redis 7.4.12 / Node 22 / Ollama 0.40.22 qwen2.5:0.5b）、合成种子数据（240000 班次、500 用户、50 线路）；优化脚本为顺序请求，不代表生产高并发。`31`/`32` 为本轮新增的受控实验（表锁放大并发窗口、单机 100 并发、800ms 测试超时阈值），仍不代表生产高并发或真实故障分布。**后续追加（2026-12-16 04:17–04:48）**：已补做 k6 v2.4.0 长时压测（4 模式 × 50 VU × 90s，TTL=3s，约 229 万请求）、双实例 Redis 分布式锁、Redis 主从切换（`evidence/redis-lock-failover.md`：无切换 1 次 trips 查询 → 复制断链窗口内主库故障 2 次，锁已复制时切换存活）与 Redlock 3 节点（`evidence/redlock-verification.md`：3/3、2/3 存活均 1 次回源，1/3 降级为 2 次）；仍未验证缓存雪崩/穿透、Sentinel/Cluster 自动切主、真实容器多副本滚动发布与 Redlock 时钟/GC 停顿；团队一页纸见 `materials/redis-lock-one-pager.pdf`。

## 3. 原始文件索引（`evidence/screenshots/raw/`）

| 编号 | 原始文本/日志 | 生成页面 |
| --- | --- | --- |
| 21 | `21-docker-compose-ps.txt` | `html/21-docker-compose-ps.html` |
| 22 | `22-mysql-tables-index-explain.txt` | `html/22-mysql-tables-index-explain.html` |
| 23 | `23-api-health.txt`、`23-api-health.pretty.json` | `html/23-api-health.html` |
| 24 | `24-api-trips-cache.txt` | `html/24-api-trips-cache.html` |
| 25 | `25-api-reservation.txt` | `html/25-api-reservation.html` |
| 26 | `26-verify-mysql.txt`（同步更新 `evidence/verification-mysql.md`） | `html/26-verify-mysql.html` |
| 27 | `27-bench-mysql.txt`、`27-optimization-section4.md`（同步更新 `evidence/mysql-redis-optimization.md`） | `html/27-bench-mysql.html` |
| 28 | `28-ollama-assistant-tip.txt`、`28-assistant-tip.pretty.json` | `html/28-ollama-assistant-tip.html` |
| 29 | `29-api-logs.txt`、`29-app-log-last10.log` | `html/29-api-logs.html` |
| 30 | `30-code-overview-facts.txt` | `html/30-code-overview.html` |
| 31 | `31-redis-breakdown.txt`（对应 `evidence/redis-breakdown.md`） | `html/31-redis-breakdown.html` |
| 32 | `32-mysql-504.txt`（对应 `evidence/mysql-timeout-504.md`） | `html/32-mysql-504.html` |
| 15/16 | `15-16-award-processing.json` | —（直接输出 .jpg） |

## 4. 执行中出现的问题与处理

1. 首次 `docker exec zhanglv-api tail -n 10 /app/mysql-api/logs/app.log` 被 Git Bash 的 MSYS 路径转换改写成 Windows 路径，报 `No such file or directory`；加 `MSYS_NO_PATHCONV=1` 后重试成功，真实输出已保存（失败信息未编造，未进入最终截图）。
2. 首版终端证据页因行 `<span>` 之间的换行导致行距翻倍；修改 `scripts/capture-evidence-pages.py` 为无换行拼接并重新截图（数据未变，仅排版）。
3. 首次截图的窗口高度估算偏小导致长页底部被截断；改为 6000px 高视口截图后按背景色自动裁掉底部空白（`24`/`27`/`28` 已确认完整包含 `[exit 0]`、`§4` 表格与格式化 JSON 末尾）。
4. 证书照片：`<LOCAL_USER>/Desktop/成果/` 文件夹内两张图片无文件名语义，经目视识别：`d9855ef0….jpg` 为传智杯证书 → 15；`微信图片_20261216024118_196_41.jpg` 为院职规赛证书 → 16。`职规赛获奖名单.docx` 未使用（含名单个人信息，不作为截图公开）。
5. 导出 Excel 时首次校验失败：样式字号 `10.5`/`9.5` 非整数，被规格校验拒绝（`styles.th.size 必须是不小于 1 的整数`）；改为 `10`/`9` 后重跑，4 个工作表与 5 个百分比公式均通过计算校验，但 Windows 下目标文件重命名瞬时被占用（`EBUSY`），待构建文件落盘后重命名为 `acceptance-2026-12-16.xlsx`，回读确认 4 个工作表、19/29/14/11 行及公式结果正确（-99.0%、-1.7%、-2.6% 等）。

## 5. Excel 导出说明（`acceptance-2026-12-16.xlsx`）

- 工作表 1 `验收总表`：列标题（编号/文件名/尺寸大小/对应证据说明/真实关键输出摘要/是否可直接放进成长赛道 PPT/状态/原始输出）与本文 §1 一致，含 15、16、21–32 共 14 项，底部附口径边界与复现命令。
- 工作表 2 `Redis击穿实测`：10 项核心指标（请求数、HTTP 200、X-Cache MISS/COALESCED/HIT、MySQL trips 查询数、每轮查询数、中位/P95/最大耗时），D 列为公式计算的变化率（`=IF(OR(B="",B=0),"",(C-B)/B)`，百分比格式），下方为 10 轮逐轮明细（含轮后 TTL 与唯一 request_id 数）。
- 工作表 3 `MySQL504实测`：修复前 / 修复后 / 端口不可达 三行对照，以及修复后同一 `request_id=req_992fefaf48cc` 的两条应用日志。
- 工作表 4 `PPT配图索引`：建议用途/页位、使用文件、裁切与讲解重点、可引用关键数据。
- 边界：Excel 仅重新排版上述真实数据，未新增未实测指标；单机回环与受控实验的边界说明已写入工作表 1 底部与工作表 2/3 末行。
