# 证据清单与实测记录 · 2026-12-16（MySQL 8 + Redis 7 业务后端 + Ollama + 优化闭环）

> 本文件是 2026-12-16 阶段的总证据索引：环境实测、现有材料判断、容器状态、表结构结果、接口与 Ollama 返回、优化前后数据、截图清单。
> 所有数字来自本机当天真实命令/脚本输出；合成数据均标注“合成演示数据”，不冒充真实运营数据。

## 1. 环境实测（原始记录见 `evidence/env-check-2026-12-16.txt`）

| 命令 | 实测结果 |
| --- | --- |
| `docker version` | Client 29.10.2（windows/amd64），Docker Desktop 4.103.0（249122），Server Engine 29.10.2（linux/amd64） |
| `docker compose version` | Docker Compose v5.8.1 |
| `docker run --rm hello-world` | 直连 Docker Hub 失败：`registry-1.docker.io:443` 连接被拒；改用 `docker.m.daocloud.io/library/hello-world` 拉取成功并输出 `Hello from Docker!` |
| `ollama --version` | `0.40.22`（Git Bash 未继承 PATH，使用 `<LOCAL_USER>\AppData\Local\Programs\Ollama\ollama.exe`；HTTP API 正常） |
| `ollama list` | `qwen2.5:0.5b`，397 MB（2026-12-16 新拉取，耗时 1 分 52 秒） |
| `curl http://127.0.0.1:11434/api/version` | `{"version":"0.40.22"}` |
| Node / npm | v22.23.4 / 10.9.9 |
| 镜像处理 | 从 `docker.m.daocloud.io/library/*` 拉取并 `docker tag` 为 `mysql:8.0`、`redis:7-alpine`、`node:22-bookworm-slim`（本机直连 Docker Hub 不通，故用镜像源；换网络环境可直接 `docker compose up -d --build`） |

## 2. 现有材料检查结论：哪些是后端核心证据，哪些只是辅助

| 材料 | 实测/检查结果 | 证据等级 | 理由 |
| --- | --- | --- | --- |
| `index.html` + `about/skills/works/writing/404.html` + `assets/` | 页面正文、作品卡、文章列表均为写死的 HTML；仅通过 `assets/js/ai-debug.js` 在 `?debug=1` 时可选调用 `GET /api/health`、`POST /api/ai/debug`（SQLite 后端 :3000）；作品/文章卡片**未**从接口渲染 | 辅助材料（前端与展示） | 不能证明后端能力；只能证明“站点可访问、前端知道如何调接口” |
| 旧 SQLite 增强后端（`server/`、`evidence/bench-query.md` 等） | Express + node:sqlite，5 个接口、10k 数据索引实测、超时降级实测 | 核心证据（第一阶段） | 真实可运行后端、有接口与超时排查数据；但只用了 SQLite，缺 MySQL/Redis/容器化 |
| **新业务后端 `mysql-api/` + `docker-compose.yml`** | MySQL 8.0.46 + Redis 7.4.12 + Express API 三容器实测 healthy；5 张业务表、240000 班次、14/14 验收、真实 Ollama 集成、索引+缓存优化前后数据 | **核心证据（本阶段，主推）** | 覆盖模块分工、数据库设计、接口文档、容器部署、实测优化闭环、本地模型集成 |
| 漳州小绿行材料（`提交材料-1114/` 下 2 份 docx、1 份 pptx、代码 zip、`提交清单.md`） | 既有提交材料记载：18 个页面、9 个云函数（adminCheck/arrivalPing/auditCheckin/commutePlan/crowdReport/dashboardStats/feedbackStats/parseReport/submitReport）、16 个数据集合、16 个测试集 379 项断言；云函数 README 建议 `reports` 复合索引但“耗时未实测” | 辅助/背景证据（真实项目实践） | 小程序是真实项目背景与业务域来源，可写“项目实践与模块分工”；其核心运行依赖微信云开发，当前未在本机重跑，不作为本轮后端核心证据；不引用未经本次复核的细分数字当成本轮实测 |
| 传智杯省赛优秀奖、院职规赛三等奖（证书/名单在桌面资料） | 既有奖项，需本人提供证书照片并遮挡隐私 | 辅助材料（个人履历） | 仅用于履历栏，不写入代码或数据 |

**对 `index.html` 的明确判断**：它是“纯静态页面 + 可选 AI 调试面板调后端”，不是由后端接口驱动的动态站点。核心后端证据应看 `mysql-api/`、`docker-compose.yml`、`evidence/mysql-redis-backend.md`、`evidence/verification-mysql.md`、`evidence/mysql-redis-optimization.md`、`evidence/ollama-integration.md`。

## 3. 新增/修改文件清单（本阶段）

- 新增 `mysql-api/`：`config.js`、`db.js`、`cache.js`、`server.js`、`sql/01_schema.sql`、`sql/03_indexes.sql`、`lib/logger.js`、`lib/ollama.js`、`scripts/seed.js`、`logs/.gitkeep`。
- 新增 `scripts/bench-mysql-optimization.js`、`scripts/verify-mysql.js`。
- 重写 `docker-compose.yml`（三容器栈；旧 SQLite 服务保留为 `--profile sqlite portfolio`）；更新 `Dockerfile`（复制 `mysql-api/`、移除会联网拉 buildkit 的 `# syntax` 头）、`.dockerignore`、`.gitignore`、`.env.example`、`package.json`（新增 `start:mysql / seed:mysql / bench:mysql / verify:mysql`，依赖新增 `mysql2@3.27.0`、`redis@4.7.1`）。
- 新增证据：`evidence/env-check-2026-12-16.txt`、`evidence/mysql-redis-backend.md`、`evidence/mysql-redis-optimization.md`（脚本生成）、`evidence/verification-mysql.md`（脚本生成）、`evidence/ollama-integration.md`、`evidence/evidence-checklist-2026-12-16.md`（本文）。
- 新增竞赛材料：`materials/ppt-p13-p19.md`、`materials/career-report-body.md`。
- 更新 `README.md`（新增“2026-12-16 业务后端与优化闭环”章节）。
- 后续追加（2026-12-16 第二轮：击穿 / 504 / 验收表）：
  - 代码：`mysql-api/cache.js`（`createSingleFlight`）、`mysql-api/lib/errors.js`（`normalizeMysqlError`）、`mysql-api/db.js`（`runQuery` / `withTransaction` 超时）、`mysql-api/config.js`（`CACHE_COALESCE`、`MYSQL_QUERY_TIMEOUT_MS`、`MYSQL_CONNECT_TIMEOUT_MS`）、`mysql-api/server.js`（`/api/trips` 单飞与错误映射）。
  - 脚本与测试：`scripts/lib/experiment-utils.js`、`scripts/bench-redis-breakdown.js`、`scripts/incident-mysql-504.js`、`tests/mysql-core.test.js`（当时 `npm test` 13/13；后续 §4.8 新增 `tests/redis-lock.test.js` 7 项后为 20/20）。
  - 证据与材料：`evidence/redis-breakdown.md`、`evidence/mysql-timeout-504.md`、`evidence/screenshots/31-redis-breakdown.png`、`32-mysql-504.png`、`evidence/screenshots/acceptance-2026-12-16.md` 与 **`acceptance-2026-12-16.xlsx`**（Excel 版验收表）、`materials/ppt-p13-p19.md` 新增 P20/P21。

## 4. 容器、数据库与接口实测结果

### 4.1 容器状态（`docker compose ps`，已实测）

| 容器 | 镜像 | 状态 | 端口 |
| --- | --- | --- | --- |
| `zhanglv-mysql` | `mysql:8.0` | Up (healthy) | 宿主 3307 → 3306 |
| `zhanglv-redis` | `redis:7-alpine` | Up (healthy) | 宿主 6380 → 6379 |
| `zhanglv-api` | `zhiyuan-zhanglv-api:local`（Dockerfile 构建） | Up (healthy) | 宿主 3001 → 3001 |

### 4.2 建表结果（`docker exec zhanglv-mysql mysql -uzhanglv -pzhanglv_pass -D zhanglv -e "SHOW TABLES;"`，已实测；文中 `zhanglv_pass` 仅为仅本地演示的默认口令）

5 张表：`crowd_reports`、`reservations`、`shuttle_routes`、`trips`、`users`。

数据量（实测）：users 500、shuttle_routes 50、trips 240000、reservations 20003（含验收测试写入 3 条）、crowd_reports 20000。`trips` 索引：`PRIMARY(id)`、`idx_trips_route_fk(route_id)`、`idx_trips_route_depart(route_id, depart_at)`；最终 `EXPLAIN`：`type=range`、`key=idx_trips_route_depart`、`rows=60`、`Extra=Using where; Using index`。

完整表设计与 3 个核心接口文档见 `evidence/mysql-redis-backend.md`。

### 4.3 验收（`npm run verify:mysql`，已实测）

14/14 通过，详见 `evidence/verification-mysql.md`。关键项：
- `/api/health`：HTTP 200，`status=ok`，MySQL 8.0.46，trips=240000，Redis ok，Ollama reachable，models=`qwen2.5:0.5b`。
- `GET /api/trips` 两次请求：第二次 `X-Cache: HIT`；`nocache=1` 返回 `X-Cache: BYPASS`。
- `POST /api/reservations`：201 创建；重复座位 409 `SEAT_TAKEN` 且服务不崩溃；不存在用户 404 `USER_NOT_FOUND`。
- `POST /api/assistant/tip`：HTTP 200，`model=qwen2.5:0.5b`，`latency_ms=4634.1`（轻载另一次 303.5 ms），`answer="博文楼摆渡的出发时间是06:30。"`。
- 参数校验：`limit=999` → 400 `VALIDATION_ERROR`；`route_id=abc` → 400；未知 API → 404 JSON。

### 4.4 优化闭环实测（`npm run bench:mysql`，已实测；详见 `evidence/mysql-redis-optimization.md`）

| 指标 | 无复合索引 | 有复合索引（无缓存） | 有复合索引 + Redis 命中 |
| --- | ---: | ---: | ---: |
| MySQL 直连中位耗时 | 3.112 ms | 0.746 ms | — |
| HTTP 接口中位耗时（route_id=7, date=2026-12-20, limit=20） | 4.766 ms | 2.038 ms | 1.276 ms |
| 有效样本 / 错误数 | 120 / 0 | 120 / 0 | 120 / 0 |

- 索引：SQL 中位下降 76.0%，HTTP 中位下降 57.2%；Redis 命中后再降 37.4%；清空后首次 `MISS` 后 120 次请求 HIT 120。所有数字为本次真实请求采集，原始样本已写入证据文件。
- 边界：单机 Docker Desktop 回环、顺序请求（并发 1）、合成数据 240000 行；不代表生产高并发。

### 4.5 Ollama 集成实测（详见 `evidence/ollama-integration.md`）

- 成功路径：`POST /api/assistant/tip` → 200，真实调用 `qwen2.5:0.5b`，耗时 4634.1 ms（本次实测；轻载另一次 303.5 ms），带 MySQL 中真实线路与 5 条班次上下文。
- 降级路径：临时实例 `OLLAMA_HOST=http://127.0.0.1:59999` → `/api/health` 200 `degraded`（db ok / redis ok / ollama unreachable ECONNREFUSED）；`/api/assistant/tip` → HTTP 503 `OLLAMA_UNAVAILABLE`，耗时 2.9 ms，返回规则建议 `fallback.mode=rule`。
- 说明：本机 Ollama 冷启动首次生成实测较慢（直连 40 tokens 用 69.57 s），暖机后很快；默认超时设为 90000 ms 并在文档中如实标注。

### 4.6 Redis 热 key 击穿实测（`npm run bench:redis`，详见 `evidence/redis-breakdown.md`）

- 受控实验：每轮 `DEL trips:7:2026-12-20:20`，并用 `LOCK TABLES trips WRITE, shuttle_routes READ` 保持 800ms 放大并发窗口；100 并发 × 5 轮 = 500 请求/模式；MySQL `general_log` 语句级精确统计实际 trips 查询数。
- 无保护（`CACHE_COALESCE=0`）：`X-Cache {"MISS":500}`，MySQL trips 查询 500 次（每轮 100），中位 838.14 ms / P95 858.15 ms。
- 单飞保护（`CACHE_COALESCE=1`）：`{"MISS":5,"COALESCED":495}`，MySQL trips 查询 5 次（每轮 1，-99.0%），中位 824.25 ms / P95 835.76 ms（-1.7% / -2.6%）。
- 两种模式全部 HTTP 200、返回 20 条、request_id 唯一，`pass:true`；结论强调回源合并/保护数据库，延迟降幅有限；单进程 Map 在多副本下每个实例仍会回源 1 次。

### 4.7 MySQL 锁等待超时实测（`npm run incident:mysql`，详见 `evidence/mysql-timeout-504.md`）

- 修复前（`MYSQL_QUERY_TIMEOUT_MS=0`）：真实表锁阻塞下客户端 2511.4 ms `TimeoutError`，未收到 HTTP 响应；解锁后 `/api/health` 200。
- 修复后（`MYSQL_QUERY_TIMEOUT_MS=800`）：813.1 ms 返回 HTTP 504 / `MYSQL_TIMEOUT`（`details.timeout_ms=800`，`driver_code=PROTOCOL_SEQUENCE_TIMEOUT`），同 `request_id=req_992fefaf48cc` 的 `request_failed` 与 `request` 两条日志均 status 504；解锁后 `/api/health` 200、正常 trips 200 / 4.5 ms / 20 条。
- 对照：MySQL 端口 59997 不可达 → 4.5 ms 返回 503 `MYSQL_UNAVAILABLE`，与 504 明确区分；`pass:true`。
- 单测：当时 `npm test` 13/13（`validation.test.js` 9 + `mysql-core.test.js` 4），后续 §4.8 追加后 **20/20**、§4.9 追加后 **27/27**；容器重建后 `npm run verify:mysql` 仍 14/14。

### 4.8 Redis 分布式锁 + k6 长时压测（2026-12-16 追加；`npm run bench:k6`，详见 `evidence/k6-breakdown-loadtest.md` 与 `evidence/redis-distributed-lock-design.md`）

- 新增实现：`mysql-api/lib/singleflight-lock.js`（`runWithRedisLock`：`SET lock:sf:{key} token NX PX 4000` + 双重检查 + 25~50ms 轮询缓存 + Lua 比较 token 释放 + 超时/Redis 不可用降级）、`cache.js` 的 `acquireLock/releaseLock`、`config.js` 的 `CACHE_DISTRIBUTED_LOCK` 等、`server.js` 的 `/api/trips` 锁路径；`tests/redis-lock.test.js` 7 项，`npm test` 当时为 **20/20**（§4.9 后为 27/27）。
- k6 v2.4.0（`.tools/k6/k6-v2.4.0-windows-amd64/k6.exe`）；4 模式 × 50 VU × 90s，热 key `trips:7:2026-12-20:20`，TTL=3s（30 次自然过期，不加表锁），约 229 万请求，全部 200/20 条、失败率 0、check 100%：
  - 单实例无保护：MySQL trips 查询 1500（每波 50，与 50 VU 同量级），每秒峰值 50；
  - 单实例进程内 single-flight：30（每波 1，-98.0%）；
  - 双实例仅进程内 single-flight：57（每波均值 1.9 / 最大 2）；
  - 双实例 + Redis 分布式锁：30（每波 1，较双实例进程内 -47.4%），`LOCK_WAIT` 1421 次，压测后无锁残留。
- 延迟如实记录：单实例无保护 vs single-flight 中位 9.85 vs 9.99 ms、P95 12.39 vs 12.36 ms，差异很小；放大证据取 DB 查询次数与每秒峰值。边界：TTL=3s 受控参数、双实例为两个临时 Node 进程、容器滚动发布未验证；单实例 Redis 的主从切换与 Redlock 已由 §4.9 补测。

### 4.9 分布式锁故障边界：Redis 主从切换 + Redlock 3 节点（2026-12-16 追加；`npm run exp:lock-failover` / `npm run exp:redlock`）

- 新增实现：`mysql-api/lib/redlock.js`（`createRedlock` / `createRedlockLockClient`：3 个独立主节点 quorum=2/3，多数派 `SET NX PX` 成功且剩余有效期 `>0` 才持有，失败回滚已写入节点，可达节点不足多数派抛 `REDIS_UNAVAILABLE`）、`config.js` 的 `CACHE_LOCK_BACKEND` / `CACHE_REDLOCK_URLS`、`server.js` 按后端选择 `lockClient`（启动日志 `cache_lock_backend` / `cache_redlock_nodes`）；`tests/redlock.test.js` 7 项，`npm test` 现为 **27/27**（validation 9 + mysql-core 4 + redis-lock 7 + redlock 7）。
- 脚本：`scripts/exp-redis-lock-failover.js`、`scripts/exp-redlock.js`、`scripts/lib/redis-exp.js`；运行时创建临时 Redis 容器（`zl-exp-*`）与临时 API 进程，结束后清理，不动运行中的三容器。
- 主从切换（`evidence/redis-lock-failover.md`，原始 `evidence/raw/redis-lock-failover.json`）：无切换基线 10 并发 = **1 MISS / 9 LOCK_WAIT / 1 次 trips 查询**；强制复制断链后主库故障并提升从库（新主 `EXISTS lockKey=0`）= **2 MISS / 8 LOCK_WAIT / 2 次 trips 查询**（数据仍正确：全部 200 / 20 条 / request_id 唯一）；锁已复制（2ms）再提升时新主 `SET NX` 被拒（锁存活）。
- Redlock（`evidence/redlock-verification.md`，原始 `evidence/raw/redlock-verification.json`）：3/3 与 2/3 存活均为 **1 MISS / 9 LOCK_WAIT / 1 次 trips 查询**、无 `cache_lock_unavailable`；1/3 存活时 10 条 `cache_lock_unavailable` + 降级进程内 single-flight = **2 MISS / 8 COALESCED / 2 次 trips 查询**，全部 200 / 20 条，存活节点锁残留为 null。
- 团队一页纸：`materials/redis-lock-one-pager.pdf`（源 `materials/redis-lock-one-pager.html`）。
- 边界：单机回环、10 并发、800ms 表锁窗口；主从切换为强制复制断链故障注入，未接 Sentinel/Cluster；Redlock 未注入时钟跳变 / GC 停顿 / 锁续期；未验证缓存雪崩 / 穿透、容器滚动发布。

## 5. 人工截图/补充清单（2026-12-16 当天；1–11 已由自动流程完成）

> 说明（2026-12-16 更新）：第 1–11 项已由自动流程真实执行并生成到 `evidence/screenshots/`（证书两张来自本人提供照片），逐项验收见 `acceptance-2026-12-16.md` 与 `acceptance-2026-12-16.xlsx`；第 12 项仍需本人决定是否公开真实联系方式。新增 `31-redis-breakdown.png`、`32-mysql-504.png` 对应 §4.6/§4.7 实测（`raw/31-redis-breakdown.txt`、`raw/32-mysql-504.txt`）。
> 截图统一放 `evidence/screenshots/`，建议文件名如下；所有命令都已在当前机器验证可执行。终端截图需你本人在桌面端打开窗口截取（我无法截取你的桌面窗口）。

| 序号 | 截图/补充项 | 操作命令或页面 | 建议文件名 | 用途 |
| ---: | --- | --- | --- | --- |
| 1 | Docker 三容器 healthy | 终端执行 `docker compose ps` | `21-docker-compose-ps.png` | 证明 MySQL 8 + Redis 7 + API 容器运行 |
| 2 | MySQL 表与索引 | `docker exec zhanglv-mysql mysql -uzhanglv -pzhanglv_pass -D zhanglv --table -e "SHOW TABLES; SHOW INDEX FROM trips; EXPLAIN SELECT t.id,t.depart_at FROM trips t WHERE t.route_id=7 AND t.depart_at>='2026-12-20' AND t.depart_at<'2026-12-21' ORDER BY t.depart_at LIMIT 20;"` | `22-mysql-tables-index-explain.png` | 建表结果与执行计划证据 |
| 3 | 健康检查 JSON | 浏览器打开 `http://127.0.0.1:3001/api/health` | `23-api-health.png` | 数据库/Redis/Ollama 三依赖状态 |
| 4 | 班次接口 + 缓存命中 | 浏览器/终端 `curl -i "http://127.0.0.1:3001/api/trips?route_id=7&date=2026-12-20&limit=20"`（连续两次，截第二次响应头 `X-Cache: HIT`） | `24-api-trips-cache.png` | Redis 缓存生效 |
| 5 | 预约成功与冲突 | `curl -i -X POST http://127.0.0.1:3001/api/reservations -H "Content-Type: application/json" -d '{"user_id":4,"trip_id":29041,"seat_no":33}'`，再重复一次截 409 `SEAT_TAKEN` | `25-api-reservation.png` | 事务占座与幂等/冲突处理 |
| 6 | 验收脚本 14/14 | 终端执行 `npm run verify:mysql` | `26-verify-mysql.png` | 接口验收汇总 |
| 7 | 优化压测输出 | 终端执行 `npm run bench:mysql`（截末尾 JSON）；并可截 `evidence/mysql-redis-optimization.md` 第 4 节表格 | `27-bench-mysql.png` | 优化前后指标 |
| 8 | Ollama 集成成功 | `ollama list`（PowerShell 若 PATH 未生效用 `& "<LOCAL_USER>\AppData\Local\Programs\Ollama\ollama.exe" list`）+ `curl -s -X POST http://127.0.0.1:3001/api/assistant/tip -H "Content-Type: application/json" -d '{"route_id":7,"date":"2026-12-20","question":"几点出门？"}'` | `28-ollama-assistant-tip.png` | 本地模型 + 后端接口集成 |
| 9 | 运行日志 | 终端执行 `docker compose logs --tail=20 api` 或 `docker exec zhanglv-api tail -n 10 /app/mysql-api/logs/app.log` | `29-api-logs.png` | request_id + 耗时 + assistant_tip 事件 |
| 10 | 项目结构/代码截图（可选） | VS Code 打开 `mysql-api/`、`docker-compose.yml`、`scripts/bench-mysql-optimization.js` | `30-code-overview.png` | PPT 模块分工页配图 |
| 11 | 证书：传智杯省赛优秀奖、院职规赛三等奖 | 本人提供证书照片/扫描件，遮挡身份证号等隐私 | `15-award-chuanzhibei.jpg`、`16-award-career-planning.jpg` | 履历佐证 |
| 12 | 真实账号资料（可选） | 真实 GitHub 地址、邮箱、微信号（替换页面 `data-placeholder` 前先自行确认是否愿意公开） | — | 站点联系信息 |

> 提示：当前 compose 栈处于运行状态；电脑重启后 `docker compose up -d` 即可恢复（数据在 Docker 卷 `mysql_data` / `redis_data`，不会丢）。若 `ollama list` 提示找不到命令，说明当前 shell 没继承 PATH，用完整路径或 PowerShell 重开即可。
