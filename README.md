# 纸鸢 · 个人作品集（静态站点 + 可选后端增强）

> **公开仓库说明（公开版）**
>
> - 本项目是**全国大学生职业规划大赛成长赛道（后端开发工程师）项目证据包**：静态作品集页面 + MySQL 8 / Redis 7 / Express 后端 + 可复现的实验证据。静态站点可直接通过 **GitHub Pages** 浏览（纯静态、无需后端）；后端不随 Pages 运行，需在**本地用 Docker** 启动。
> - 文中所有性能、压测与排查数据均来自**本机脚本实测**，属单机回环 / 受控实验，合成种子数据与实验边界已在 `evidence/` 中标注，**不代表生产环境，也不写“生产已上线”**。
> - 文中出现的 `zhanglv_pass`、`root_pass_change_me` 等口令与示例邮箱均为**仅本地演示**的默认占位，不是真实凭据或真实邮箱；公开部署时请用环境变量覆盖，切勿复用。
> - 公开版**未包含**真实证书原图与含个人信息的表格/材料：`evidence/screenshots/15-award-chuanzhibei.jpg`、`16-award-career-planning.jpg`、`acceptance-2026-12-16.xlsx`、`raw/15-16-award-processing.json`、`materials/career-report-body.md`、`materials/ppt-p13-p19.md`，待本人确认是否公开或脱敏后再补；相关隐私说明文字也已做隐去处理。
> - 证据文档（`.md` / `.html` / `.txt`）中的本机用户目录路径已脱敏为 `<LOCAL_USER>`，本机工作区路径已脱敏为 `<LOCAL_WORKSPACE>`；`evidence/screenshots/` 下 **26、27、28、31、32 号 PNG 截图**已用脱敏后的 `html/` 重新导出替换（2026-12-16），位图中不再出现脱敏前的本机路径（`html/` 中占位符的尖括号已做 HTML 转义，位图里显示为 `<LOCAL_USER>` / `<LOCAL_WORKSPACE>`）。
> - 仓库地址：https://github.com/kiteinthelight/career-backend-evidence
> - 在线访问（GitHub Pages）：https://kiteinthelight.github.io/career-backend-evidence/
> - 答辩材料（2026-12-17 更新）：`deliverables-v2/ppt-v2-draft.pptx`（24 页可编辑 PPT）与同步文案 `deliverables-v2/ppt-24-pages-v2.md`、`report-outline-v2.md`、`old-new-mapping.md`。

一套**纯原生**（HTML + CSS + JavaScript）的多页面个人作品集站点，外加一个**可选**的 Node.js + Express + SQLite 后端。
暖调胶片质感、米白纸底、低饱和的暖黄与淡青，标题用楷体，动效像风一样慢。

**项目定位：** 静态站点是主体，GitHub Pages 纯静态可用性不变；后端是可选的“能力增强层”，用来补齐后端岗位所需的数据库、REST 接口、工程化日志、超时排查与可复现证据链。不启动后端时，所有页面照常浏览；执行 `npm start` 后，站点通过同源 `/api/*` 提供接口。

内置一套**本地 AI 网页调试面板**：截图 → 交给本机 Ollama 多模态模型看图 → 指出布局/样式问题 → 给出可注入试跑的修复代码。
面板**默认对访客完全隐藏**，只有加 `?debug=1` 时才会出现。启动后端后，面板优先走 `/api/ai/debug`（5 秒超时 + 结构化降级 + 请求 ID）；纯静态或后端不可用时回退原本地 Ollama 直连。

> 说明：所有性能、压测、排查数字都由仓库脚本真实运行生成并写入 `evidence/`；未实测项（Docker 构建、线上部署、真实 Ollama 成功回复）均明确标注，不编造数据、不伪造实习/奖项。

---

## 最新阶段（2026-12-16）：MySQL 8 + Redis 7 业务后端与优化闭环

> 说明：本机已安装 Docker Desktop 29.10.2 / Compose v5.8.1、Ollama 0.40.22 与模型 `qwen2.5:0.5b`。下文中“Docker 未实测”属于第一阶段（SQLite 单服务）的历史记录，**当前以本节及 `evidence/evidence-checklist-2026-12-16.md` 为准**。

### 1. 现有材料判断（哪些是后端核心证据）

| 材料 | 判断 | 说明 |
| --- | --- | --- |
| `index.html` 等 6 个页面 + `assets/` | 辅助材料（前端展示） | 页面数据写死在 HTML；仅 `assets/js/ai-debug.js` 在 `?debug=1` 时可选调用 `/api/health`、`/api/ai/debug`；作品/文章接口未被页面渲染 |
| `server/` + `evidence/bench-query.md` 等（第一阶段） | 核心证据（SQLite 阶段） | Express + node:sqlite，10k 数据索引实测、超时降级实测；缺 MySQL/Redis/容器 |
| **`mysql-api/` + `docker-compose.yml` + `scripts/*mysql*`（本阶段）** | **核心证据（主推）** | 5 张业务表、5 个接口、MySQL 8 + Redis 7 + API 三容器、Ollama 真调用、索引+缓存优化闭环 |
| 漳州小绿行提交材料（`提交材料-1114/` docx/pptx/zip） | 辅助/背景证据 | 既有项目实践与业务域来源：9 个云函数、16 个集合（据 `提交清单.md`）；其云数据库索引“耗时未实测”，未在本机重跑，不作本轮实测数据 |
| 传智杯省赛优秀奖、院职规赛三等奖 | 辅助材料（履历） | 需本人提供证书照片并遮挡隐私 |

### 2. 本阶段架构与模块分工

```text
浏览器 / curl / 压测脚本
        │ HTTP :3001
        ▼
[zhanglv-api] Node 22 + Express 4 + mysql2 + redis   （server.js / db.js / cache.js / lib/ollama.js / lib/logger.js）
        ├──▶ [zhanglv-mysql] MySQL 8.0.46（users / shuttle_routes / trips / reservations / crowd_reports）
        ├──▶ [zhanglv-redis] Redis 7.4.12（trips:{route_id}:{date}:{limit}，TTL 60s）
        └──▶ 宿主机 Ollama 0.40.22 :11434（/api/generate，qwen2.5:0.5b）
```

- `mysql-api/`：业务后端代码与建表 SQL（`sql/01_schema.sql`、`sql/03_indexes.sql`）、种子脚本（`scripts/seed.js`）。
- `scripts/bench-mysql-optimization.js`：自动切换索引/清空缓存并实测，生成 `evidence/mysql-redis-optimization.md`。
- `scripts/verify-mysql.js`：14 项接口验收，生成 `evidence/verification-mysql.md`。
- `docker-compose.yml`：默认启动 `mysql` + `redis` + `api`；旧 SQLite 服务保留在 profile `sqlite`（`docker compose --profile sqlite up -d portfolio`）。
- 我的职责（本阶段）：业务表与索引设计、5 个 REST 接口实现与错误处理、容器编排与镜像源处理、优化脚本与证据整理、Ollama 集成与降级验证。

### 3. Docker 启动方式（本机已实测）

```bash
docker compose up -d --build       # MySQL 8 + Redis 7 + API，三容器 healthy
docker compose ps
npm run seed:mysql                 # 合成演示数据：500 用户 / 50 线路 / 240000 班次 / 20000 预约 / 20000 上报
npm run verify:mysql               # 14/14 通过 -> evidence/verification-mysql.md
npm run bench:mysql                # 生成 evidence/mysql-redis-optimization.md
npm run bench:redis                # Redis 热 key 击穿实测（无保护 vs 单飞保护）-> evidence/redis-breakdown.md
npm run incident:mysql             # MySQL 表锁阻塞超时实测（修复前挂起 -> 修复后 504）-> evidence/mysql-timeout-504.md
npm run bench:k6                   # k6 长时压测（50 VU × 90s × 4 模式）-> evidence/k6-breakdown-loadtest.md
npm run exp:lock-failover          # Redis 主从切换实测（基线 / 锁已复制切换 / 复制断链窗口故障）-> evidence/redis-lock-failover.md
npm run exp:redlock                # Redlock 3 节点实测（3/3、2/3、1/3 存活）-> evidence/redlock-verification.md
```

- 本机直连 Docker Hub 失败（`registry-1.docker.io` 连接被拒），已从 `docker.m.daocloud.io/library/*` 拉取并打 tag 为 `mysql:8.0`、`redis:7-alpine`、`node:22-bookworm-slim`；换网络后可直接 `docker compose up -d --build`。
- `.env.example` 新增：`API_PORT=3001`、`MYSQL_*`（宿主端口 3307）、`REDIS_URL`（宿主端口 6380）、`CACHE_TTL_SECONDS=60`、`CACHE_COALESCE=1`、`CACHE_DISTRIBUTED_LOCK=0`（多副本设为 1 启用 Redis 分布式锁）、`CACHE_LOCK_BACKEND=redis`（`redlock` 需配合 `CACHE_REDLOCK_URLS` 至少 3 个独立主节点）、`CACHE_REDLOCK_URLS=`、`CACHE_LOCK_TTL_MS=4000`、`CACHE_LOCK_WAIT_MS=1500`、`CACHE_LOCK_POLL_MS=25`、`OLLAMA_MODEL=qwen2.5:0.5b`、`OLLAMA_TIMEOUT_MS=90000`。
- k6 二进制：`bench:k6` 使用 `.tools/k6/k6-v2.4.0-windows-amd64/k6.exe`（官方 release 下载，可用 `K6_BIN` 指向其他路径）。
- 容器数据存于 Docker 卷 `mysql_data`、`redis_data`；重启只需 `docker compose up -d`。

### 4. 业务接口一览（详见 `evidence/mysql-redis-backend.md`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | MySQL / Redis / Ollama 三依赖状态与数据量统计 |
| GET | `/api/routes?kind=&origin=&limit=` | 线路列表（按类型/起点筛选） |
| GET | `/api/trips?route_id=&date=&limit=&nocache=` | 按线路+日期查询班次；Redis 缓存 `X-Cache: HIT/MISS/BYPASS`；同 key 并发失效时进程内 single-flight 合并回源，跟随请求返回 `X-Cache: COALESCED`；`CACHE_DISTRIBUTED_LOCK=1` 时改用 Redis 分布式锁跨进程 single-flight，跟随请求返回 `X-Cache: LOCK_WAIT`（锁后端默认 `CACHE_LOCK_BACKEND=redis` 单实例，可设 `redlock` + `CACHE_REDLOCK_URLS` 用 ≥3 个独立节点多数派；`CACHE_COALESCE=0` 可关闭对照） |
| POST | `/api/reservations` | 预约占座：事务 + `FOR UPDATE` + 容量校验 + `UNIQUE(trip_id, seat_no)` |
| POST | `/api/assistant/tip` | 读取 MySQL 线路/班次上下文 → Ollama `/api/generate`；超时/不可达返回结构化错误与规则降级 |

- `GET /api/trips` 错误码：MySQL 查询超过 `MYSQL_QUERY_TIMEOUT_MS`（默认 3000，实测用 800）返回 `504 MYSQL_TIMEOUT`（`details:{timeout_ms, driver_code}`）；连接不可用返回 `503 MYSQL_UNAVAILABLE`。mysql2 timeout 仅停止客户端等待，不会取消服务端语句（边界见 `evidence/mysql-timeout-504.md`）。

### 5. 优化闭环实测（2026-12-16，全部来自脚本输出）

| 指标（`GET /api/trips?route_id=7&date=2026-12-20&limit=20`） | 无复合索引 | 有复合索引（无缓存） | 有复合索引 + Redis 命中 |
| --- | ---: | ---: | ---: |
| MySQL 直连中位耗时 | 3.112 ms | 0.746 ms | — |
| HTTP 中位耗时 | 4.766 ms | 2.038 ms | 1.276 ms |
| 错误数 / 样本 | 0 / 120 | 0 / 120 | 0 / 120 |

- 无索引时 `EXPLAIN`：`key=idx_trips_route_fk`、`Using filesort`；加索引后：`type=range`、`key=idx_trips_route_depart`、`rows=60`、`Using where; Using index`。
- MySQL 中位下降 76.0%（约 4.17×），HTTP 中位下降 57.2%，缓存命中后再降 37.4%；清空后 120 次请求 HIT 120。（2026-12-16 复测值；bench 每次运行会有少量波动，以 `evidence/mysql-redis-optimization.md` 为准）
- 边界：单机 Docker Desktop 回环、顺序请求（并发 1）、240000 行合成数据，不代表生产高并发。
- 报告可直接引用的段落已生成在 `evidence/mysql-redis-optimization.md` §6。

**击穿与超时实测（2026-12-16，受控实验：真实表锁放大并发窗口）**

- Redis 热 key 击穿（`npm run bench:redis`）：每轮 DEL 热 key `trips:7:2026-12-20:20` 并用 `LOCK TABLES trips WRITE, shuttle_routes READ` 保持 800ms，100 并发 × 5 轮 = 500 请求/模式；MySQL `general_log` 精确计数。无保护：`X-Cache {"MISS":500}`、DB 查询 **500** 次；单飞保护：`{"MISS":5,"COALESCED":495}`、DB 查询 **5** 次（**-99.0%**）；HTTP 中位 838.14→824.25 ms（-1.7%）、P95 858.15→835.76 ms（-2.6%），主要收益是回源合并，延迟降幅有限。全部 200 / 20 条 / request_id 唯一。边界：单进程 Map，多副本需 Redis 分布式锁；单机回环，不代表生产高并发。
- MySQL 504（`npm run incident:mysql`）：真实表锁阻塞下，修复前（`MYSQL_QUERY_TIMEOUT_MS=0`）客户端 2511.4ms `TimeoutError` 无响应；修复后（800ms）**813.1ms 返回 HTTP 504 / `MYSQL_TIMEOUT`**（`driver_code=PROTOCOL_SEQUENCE_TIMEOUT`），同 request_id 两条日志均 status 504；解锁后 `/api/health` 200、正常 trips 200 / 4.5ms / 20 条；MySQL 端口不可达 4.5ms 返回 503 `MYSQL_UNAVAILABLE`。
- 单测 `npm test` 27/27（validation 9 + mysql-core 4 + redis-lock 7 + redlock 7）。

**k6 长时压测与 Redis 分布式锁（2026-12-16，`npm run bench:k6`，`evidence/k6-breakdown-loadtest.md`）**

- 环境：k6 v2.4.0；4 种模式 × 50 VU × 90s，目标热 key `trips:7:2026-12-20:20`，TTL 缩短为 3s（30 次自然过期，不加表锁），累计约 229 万请求，全部 HTTP 200、20 条、失败率 0%、check 100%。
- 实测：单实例无保护 **1,500** 次 MySQL trips 查询（每波 50 次，与 50 VU 同量级放大）；单实例进程内 single-flight **30 次**（每波 1 次，**-98.0%**）；双实例仅进程内 single-flight **57 次**（每波均值 1.9、最大 2，按副本数回潮）；双实例 + Redis 分布式锁 **30 次**（每波 1 次，较双实例进程内 **-47.4%**），压测结束无锁键残留。
- 延迟如实说明：本次高 RPS 下单实例无保护与 single-flight 的 HTTP 中位几乎相同（9.85 vs 9.99 ms），主要耗时来自同机 HIT 路径与 k6 共享 CPU；放大证据看 DB 回源次数与每秒峰值（50 vs 1）。
- 实现方案：`evidence/redis-distributed-lock-design.md`（`SET lock:sf:{key} token NX PX 4000` + 双重检查 + 轮询缓存 25~50ms + Lua 比较 token 删除 + 超时/Redis 故障降级进程内 single-flight）；单测 `tests/redis-lock.test.js` 7 项。
- 仅 k6 自身的边界：TTL=3s 受控参数、两实例为临时 Node 进程模拟（非真实容器多副本滚动发布）、未验证缓存雪崩/穿透；主从切换与 Redlock 已在下方另行补测。

**主从切换与 Redlock 补测（2026-12-16，`npm run exp:lock-failover` / `npm run exp:redlock`）**

- 主从切换（`evidence/redis-lock-failover.md`，原始数据 `evidence/raw/redis-lock-failover.json`）：临时 Redis 主从容器（真实 `--replicaof`）+ 两个临时 API 进程 + MySQL 表锁 800ms 窗口；10 并发无切换基线 **1 MISS / 9 LOCK_WAIT / 1 次 trips 查询**；复制断链后主库故障并提升从库（新主 `EXISTS lockKey=0`），同波 **2 MISS / 8 LOCK_WAIT / 2 次 trips 查询**，全部 HTTP 200 / 20 条 / `request_id` 唯一（数据仍正确，保护失效）；锁已复制到从库（耗时 2ms）再提升时新主 `SET NX` 被拒（锁存活）。
- Redlock 3 独立主节点（`evidence/redlock-verification.md`，原始数据 `evidence/raw/redlock-verification.json`，`mysql-api/lib/redlock.js` + `tests/redlock.test.js` 7 项）：quorum=2/3；3/3 与 2/3 存活均为 **1 MISS / 9 LOCK_WAIT / 1 次 trips 查询**、无 `cache_lock_unavailable` 日志；1/3 存活时降级进程内 single-flight，**2 MISS / 8 COALESCED / 2 次 trips 查询**（`cache_lock_unavailable` 10 条），接口全部 200 / 20 条，存活节点无锁残留。
- 可选配置：`CACHE_DISTRIBUTED_LOCK=1` + `CACHE_LOCK_BACKEND=redlock` + `CACHE_REDLOCK_URLS=redis://...:6393,redis://...:6394,redis://...:6395`（≥3 个独立节点，奇数）；默认仍为 `redis` 单实例后端，不改现有行为。
- 团队一页纸：`materials/redis-lock-one-pager.pdf`（源文件 `materials/redis-lock-one-pager.html`）。
- 仍有边界：主从切换为强制复制断链的受控故障注入（未接 Sentinel/Cluster 自动切主）；Redlock 未注入时钟跳变/GC 停顿/锁续期；两实例为临时 Node 进程，非真实容器滚动发布；未验证缓存雪崩/穿透。

### 6. 本阶段实测记录与竞赛材料索引

- 环境实测原始输出：`evidence/env-check-2026-12-16.txt`
- 证据清单与人工截图清单：`evidence/evidence-checklist-2026-12-16.md`
- 后端与接口文档：`evidence/mysql-redis-backend.md`
- 验收 14/14：`evidence/verification-mysql.md`
- 优化闭环：`evidence/mysql-redis-optimization.md`
- Ollama 集成：`evidence/ollama-integration.md`
- Redis 热 key 击穿实测：`evidence/redis-breakdown.md`（截图 `evidence/screenshots/31-redis-breakdown.png`）
- MySQL 504 超时实测：`evidence/mysql-timeout-504.md`（截图 `evidence/screenshots/32-mysql-504.png`）
- 截图验收表：`evidence/screenshots/acceptance-2026-12-16.md`；**Excel 版** `evidence/screenshots/acceptance-2026-12-16.xlsx`（验收总表 / Redis击穿实测 / MySQL504实测 / PPT配图索引 / k6长时压测）
- k6 长时压测：`evidence/k6-breakdown-loadtest.md`（原始输出 `evidence/raw/k6-*.stdout.txt`、`k6-*.summary.json`、`k6-breakdown-report.json`）
- Redis 分布式锁实现方案：`evidence/redis-distributed-lock-design.md`（代码 `mysql-api/lib/singleflight-lock.js`、`mysql-api/cache.js`、`tests/redis-lock.test.js`）
- Redis 主从切换实测：`evidence/redis-lock-failover.md`（代码 `scripts/exp-redis-lock-failover.js`、`scripts/lib/redis-exp.js`）
- Redlock 实测：`evidence/redlock-verification.md`（代码 `mysql-api/lib/redlock.js`、`scripts/exp-redlock.js`、`tests/redlock.test.js`）
- **团队一页纸**：`materials/redis-lock-one-pager.pdf`（源 `materials/redis-lock-one-pager.html`）
- **成长赛道 PPT P13–P19 文案**：`materials/ppt-p13-p19.md`（含 P20 击穿、P21 504、P22 分布式锁 + k6）
- **生涯发展报告正文**：`materials/career-report-body.md`

---

## 零、可选后端增强（职规赛证据入口）

### 1. 实际环境与技术栈（如实记录）

| 项目 | 本机实测情况 |
| --- | --- |
| 操作系统 | Windows 11（win32 x64），AMD Ryzen 9 8940HX，32 逻辑核 |
| Node.js / npm | v22.23.4 / 10.9.9 |
| Web 框架 | Express 4.22.3 |
| 配置加载 | dotenv 16.6.1 |
| 数据库 | SQLite 3.53.4；目标驱动是 `better-sqlite3`，但本机安装时原生构建/预编译下载卡住，`server/db.js` 做了驱动适配层，本机实际运行使用 Node 22 内置 `node:sqlite`。若环境成功安装 `better-sqlite3`，适配层会优先使用它 |
| Docker | **未安装，Docker 构建/运行未实测**；`Dockerfile` 与 `docker-compose.yml` 已提供，命令见 `evidence/deployment.md` |
| Ollama | 本机 `127.0.0.1:11434` **未启动**；超时/不可达降级路径已实测，真实模型成功回复路径未实测 |
| Python | 3.13.14（仅环境存在，本次后端未使用 Python/FastAPI） |

### 2. 本地运行

```bash
npm install
npm start                 # 启动 http://localhost:3000，同时托管静态站点与 /api/*
npm test                  # 9 个单元测试
npm run verify            # 16 项接口/静态站点验收，写 evidence/verification.md
npm run bench:query       # 重建 10000 条测试数据并对比索引前后，写 evidence/bench-query.md
npm run bench:api         # 需先 npm start；对本机接口发 300 次请求，写 evidence/bench-api.md
npm run incident          # 复现 Ollama 挂起/不可达与 5 秒超时降级，写 evidence/incident-ollama-timeout.md
```

- 纯静态预览：仍可双击 `start-preview.bat` 或 `python -m http.server 5500 --bind 0.0.0.0`，不依赖 Node 后端。
- 直接打开 `index.html`（`file://`）也能看页面；此时 AI 面板跳过 `/api/ai/debug`，直接按本机 Ollama 直连说明工作。
- 数据库文件默认 `server/data/portfolio.sqlite`；日志默认 `server/logs/app.log`；两者均在 `.gitignore` 中，不入库。
- 环境变量见 `.env.example`：`PORT`、`DB_PATH`、`LOG_DIR`、`OLLAMA_HOST`、`OLLAMA_MODEL`、`OLLAMA_TIMEOUT_MS`、`ALLOWED_ORIGIN`。

### 3. REST API 一览

| 方法 | 路径 | 说明 | 成功响应要点 |
| --- | --- | --- | --- |
| GET | `/api/health` | 服务状态、SQLite 状态与行数、Ollama 可达性 | 200；Ollama 不可达时 `status:"degraded"` |
| GET | `/api/works?tech=&limit=` | 按技术栈模糊筛选作品，`created_at` 倒序；`limit` 默认 20、最大 100 | `{ ok:true, request_id, data:[...], meta }` |
| GET | `/api/posts?tag=&limit=` | 按标签模糊筛选文章，`published_at` 倒序 | 同上 |
| POST | `/api/ai/debug` | 接收 `{prompt, model?}`（可选 `images/context/temperature`），代理到 `OLLAMA_HOST/api/chat`，5 秒超时 | 成功 200；超时 504 `OLLAMA_TIMEOUT`；不可达 503 `OLLAMA_UNAVAILABLE`；均写 `debug_logs` 与 `app.log` |
| GET | `/api/debug/logs?limit=20` | 最近调试日志，prompt 摘要与错误信息脱敏 | `data:[{request_id,status,latency_ms,prompt_excerpt,...}]` |

完整请求/响应示例与错误码表见 `evidence/api.md`。

### 4. 新增目录说明

```text
server/                后端代码与表结构（app.js / server.js / config.js / db.js / schema.sql / logger.js / lib/）
server/data/           SQLite 数据文件（已 .gitignore）
server/logs/           运行日志 app.log（已 .gitignore）
scripts/               初始化、压测、故障复现、验收脚本
evidence/              可复现证据文档、截图清单（screenshots/README.md）
posts/                 新增 4 篇技术文章（HTML，沿用原文章样式）
assets/js/config.js    可选后端地址配置（apiBase / backend）
```

静态托管只开放 `assets/`、`posts/`、`evidence/` 与 6 个静态页面，**不暴露** `server/`、数据库文件、`.env` 与脚本；实测 `GET /server/data/portfolio.sqlite` 返回 404。

### 5. 职规赛证据索引（岗位要求 → 证据 → 状态）

| 岗位要求 | 项目证据 | 可复现命令 / 文件 | 可截图或日志 | 当前状态 |
| --- | --- | --- | --- | --- |
| 数据库表与索引 | `works` / `posts` / `debug_logs` 三表；`created_at`、`published_at` 索引；32+32 条种子数据 | `server/schema.sql`、`scripts/init-db.js`、`npm run init-db` | 终端初始化输出、`server/data/portfolio.sqlite` | 已实测 |
| 查询与索引意识 | 10000 条 works 索引前后对比：中位 1.142 → 0.119 ms（-89.6%）；COUNT 对照无提升 | `npm run bench:query` → `evidence/bench-query.md` | 压测终端输出、执行计划 | 已实测 |
| REST 接口与校验 | 5 个 API；`limit=0/999/abc`、非法 JSON、空 prompt 均返回结构化 400；未知 API 返回 JSON 404 | `npm start` + `npm run verify` → `evidence/verification.md`、`evidence/api.md` | 终端 curl 输出、接口文档页 | 已实测（16/16 通过） |
| 工程化：日志/错误处理/CORS | 请求 ID、方法/路径/状态码/耗时写 `app.log`；统一错误中间件；CORS 白名单 + 同源放行 | `server/app.js`、`server/logs/app.log`、`npm run verify` | 日志片段、403/400 响应截图 | 已实测 |
| 故障排查与降级 | TCP 黑洞复现挂起：无超时 8 秒仍 pending；修复后 504 耗时 5032.8 ms；端口不可达 503 耗时 25.5 ms；`debug_logs` 与 `app.log` 可对应 | `npm run incident` → `evidence/incident-ollama-timeout.md` | 故障复盘页、日志与 JSON 响应 | 已实测降级路径；真实 Ollama 成功路径未实测 |
| AI 接入（Ollama 代理） | 后端代理 `/api/ai/debug` + 前端 `ai-debug.js` 优先走代理，展示 loading / 请求 ID / 降级提示 | `server/lib/ollama.js`、`assets/js/ai-debug.js`、`assets/js/config.js` | `/?debug=1` 面板降级提示截图 | 代码与降级已实现；浏览器截图待人工 |
| 接口压测 | 本机回环并发 10、每接口 300 次：works QPS 1175.1 / P95 10.27 ms；health QPS 579.6 / P95 18.757 ms；错误率 0% | `npm run bench:api` → `evidence/bench-api.md` | 压测终端输出 | 已实测（仅本机回环，不代表生产高并发） |
| 容器化部署 | 多阶段根目录 `Dockerfile` + `docker-compose.yml`，挂载 data/logs | `docker build -t zhiyuan-portfolio .`、`docker compose up --build` → `evidence/deployment.md` | Docker 运行截图 | **未实测（本机无 Docker）** |
| 技术写作 | 新增 4 篇文章并更新 `writing.html`、`works.html` | `posts/2026-12-*.html`、`evidence/screenshots/README.md` | 文章页截图 | 已生成；页面截图待人工 |
| 线上部署 | 静态站点继续可部署 GitHub Pages；后端可部署 Render/Railway/Fly.io | `evidence/deployment.md` | 线上地址与访问截图 | **未实测（需真实账号/域名）** |

更细的“岗位要求—文件—命令—截图—状态”矩阵见 `evidence/evidence-map.md`。

### 6. 人工补充材料（占位，不伪造）

以下内容只有本人能提供，代码与种子数据中均未编造：

- [ ] **传智杯省赛优秀奖**：证书照片/扫描件 → 建议放 `evidence/screenshots/award-chuanzhibei.jpg`，并在报告里写明赛项、年份、奖项级别。
- [ ] **院职规赛三等奖**：证书照片/扫描件 → 建议放 `evidence/screenshots/award-career-planning.jpg`。
- [x] **GitHub 仓库地址**：各页导航与页脚的 GitHub 占位链接已统一指向 `https://github.com/kiteinthelight/career-backend-evidence`，并移除了对应的 `data-placeholder` 属性（项目卡片上的「源码 / 仓库」暂统一指向本仓库根目录）。
- [x] **联系区占位已清理（2026-12-16）**：各页页脚的 Email 与微信占位行已删除，页脚 Contact 栏仅保留 GitHub 链接；正文中的邮件入口改为 GitHub 主页链接 `https://github.com/kiteinthelight`，对应 `data-placeholder` 已一并移除。未编造真实邮箱或微信号。
- [x] **线上部署地址**：GitHub Pages 已上线，地址 `https://kiteinthelight.github.io/career-backend-evidence/`（main 分支 `/` 目录）；Render / Railway / Fly.io 未部署。
- [ ] **Docker 构建与运行截图**：在有 Docker 的机器执行 `evidence/deployment.md` 的命令后补图；当前本机未实测。
- [ ] **Ollama 真实调用截图**：启动 `ollama serve` 并拉取模型后，用 `curl` 与 `/?debug=1` 面板各截一张；当前只实测了不可达/超时降级。

### 7. 已经实测的关键数据（摘要）

- `npm test`：9 / 9 通过；`npm run verify`：16 / 16 通过（`evidence/verification.md`）。
- 索引实测：works 中位 **1.142 ms → 0.119 ms**（-89.6%，约 9.6×）；posts **0.320 ms → 0.131 ms**（-59.1%）；COUNT 对照 0.883 → 0.904 ms（无实质变化）。`evidence/bench-query.md`。
- 接口压测（本机回环，并发 10）：`/api/works` QPS **1175.1**、P95 **10.27 ms**、错误率 0%；`/api/health` QPS **579.6**、P95 **18.757 ms**、错误率 0%。`evidence/bench-api.md`。
- 超时排查：无超时直连黑洞端口 **8039 ms 仍 pending**；修复后挂起场景 **504 / 5032.8 ms**；端口不可达 **503 / 25.5 ms**；`debug_logs` status=`timeout`、`latency_ms=5008`。`evidence/incident-ollama-timeout.md`.

### 8. 相关文件

- 架构与请求链路：`evidence/architecture.md`
- 接口清单与示例：`evidence/api.md`
- 部署（本地 / Docker / Render / Railway / Fly.io）：`evidence/deployment.md`
- 截图清单：`evidence/screenshots/README.md`
- 4 篇技术文章：`posts/2026-12-static-site-to-backend-api.html`、`posts/2026-12-sqlite-index-benchmark.html`、`posts/2026-12-ollama-proxy-timeout.html`、`posts/2026-12-docker-local-deploy.html`

---

## 一、目录结构

```
.
├── index.html          # 首页 HOME（大图主视觉 + 便签卡）
├── about.html          # 关于我 ABOUT
├── skills.html         # 技能 SKILLS
├── works.html          # 作品集 WORKS（含新增“可选后端增强”作品卡）
├── writing.html        # 技术博客 WRITING（10 篇条目：5 已发布 + 5 草稿）
├── 404.html            # 404 页（GitHub Pages 会自动使用）
├── posts/
│   ├── 2026-11-miniprogram-cloud.html          # 原有示例文章
│   ├── 2026-12-static-site-to-backend-api.html # 新增：静态站点到可选后端
│   ├── 2026-12-sqlite-index-benchmark.html     # 新增：SQLite 索引实测
│   ├── 2026-12-ollama-proxy-timeout.html       # 新增：Ollama 超时排查
│   └── 2026-12-docker-local-deploy.html        # 新增：Docker 与降级
├── assets/
│   ├── css/style.css   # 全部样式（按模块分节，带注释）
│   ├── img/
│   │   └── hero-kite.jpg  # 首页主视觉（风筝 · 落日 · 草地）
│   └── js/
│       ├── main.js     # 站点交互：导航/进场/标题随风/技能条/筛选
│       ├── config.js   # 可选后端地址配置（apiBase / backend）
│       └── ai-debug.js # 本地 AI 调试面板（后端代理优先 + 原 Ollama 直连回退）
├── server/             # 可选后端：Express 应用、SQLite 适配、Ollama 代理、表结构
│   ├── app.js  server.js  config.js  db.js  logger.js  schema.sql  seed-data.js
│   ├── lib/            # validation.js / cors.js / ollama.js
│   ├── data/           # SQLite 数据文件（.gitignore）
│   └── logs/           # app.log（.gitignore）
├── scripts/            # init-db / init-test-data / bench-query / bench-api / incident-test / verify
├── evidence/           # 证据文档、实测报告与 screenshots/README.md
├── tests/              # node:test 单元测试
├── Dockerfile          # 多阶段镜像（本机未安装 Docker，构建未实测）
├── docker-compose.yml  # data / logs 卷挂载
├── package.json  package-lock.json  .env.example  .dockerignore
├── .nojekyll           # 告诉 GitHub Pages 不要用 Jekyll 处理
├── start-preview.bat   # Windows 双击启动纯静态预览（自动选地址）
└── README.md
```

页面之间没有共用模板引擎，导航与页脚是各页内联的（方便直接双击打开）。
改导航时 5 个页面一起改即可，结构完全一致。

---

## 二、视觉说明

### 1. 配色

全部集中在 `style.css` 顶部的 `:root`，改一处就能整站换色：

| 令牌 | 值 | 用在哪 |
| --- | --- | --- |
| `--paper` | `#FAF6ED` | 米白纸底 |
| `--card` | `#FFFCF6` | 卡片纸 |
| `--ink` | `#3A342B` | 主文字（暖黑，不用纯黑） |
| `--sun` / `--sun-deep` | `#E3B27A` / `#C0894F` | 浅暖黄、落日橘（强调色） |
| `--sky` / `--sky-soft` | `#A7BFD2` / `#DCE7EE` | 低饱和天空蓝 |
| `--teal` | `#9DBDB5` | 淡青（次强调） |

> 早期版本用过的 `--green` / `--cyan` 仍保留为别名，指向新的暖色，避免旧样式引用报错。

### 2. 字体

- **正文**：系统无衬线栈（PingFang SC / 微软雅黑 / HarmonyOS Sans…），干净轻盈。
- **标题**：`--serif` 栈，优先 `Ma Shan Zheng`（装了就有书法感），其次 `STKaiti` → `Kaiti SC` → `KaiTi 楷体`。
  Windows 只自带楷体，所以现在实际渲染是楷体；想让标题更有笔锋，装一款书法字体（如「马善政毛笔楷书」）即可自动生效，**不需要改代码**。
- 不引任何在线字体，国内访问不会卡在字体加载上。

### 3. 场景元素（风筝 / 风 / 草地）

全部用**内联 SVG 画在 CSS / HTML 里**，不额外请求图片：

| 元素 | 位置 | 实现 |
| --- | --- | --- |
| 主风筝（首页） | 首屏右上角天空 | `index.html` 里的 `.sky-kite`，本体绕顶部系点轻晃，尾巴向右甩开、虚线风筝线向下渐隐；三组动画周期不同（7.5s / 3.8s / 6.5s），像被风托着飘。900px 以下自动隐藏，避免压住导航 |
| 入场的风筝 | 首页 + 各内页页头 | 刷新后 0.1 秒，主风筝从右上斜插进来，落点时略微过冲再回摆（`kiteEnter` 2.5s）。内页页头那只同样飞入（`headKiteEnter` 1.15s），1.35s 后把场子交给持续的 `kiteBob` |
| 伴飞的小风筝 | 首页天空中部 | `kite-far--mate`，比主风筝晚 0.7 秒从右侧飞进来，停在左边一点的位置，像另一只跟着风走 |
| 横穿天际的风筝 | 首页，一次性的 | `kite-cross`，刷新后 1.05 秒从左飞入，9.5 秒横穿整个屏幕后消失，只在首次加载时飞一次 |
| 远景风筝 | 首页 2 只、每个内页 2 只 | `kite-far--a/b`、`kite-far--head-a/b`，22–36px 的小尺寸 + 低透明度拉开纵深感，30–46 秒一轮缓慢摇晃 |
| 风筝（内页页头） | 各内页页头右上角、404 页 | `.page-head::after`、`body[data-page="404"] .page::after`，9–11 秒一个来回的轻微起伏 |
| 风 | 首页首屏、内页页头 | `::before` 里的三道虚线流线，52 秒横移一轮，左侧用遮罩淡出，不穿正文 |
| 草地 | 页脚底部 | 三层 `.grass-row`（远/中/近），滚到页脚才"长出来"，之后各按自己的节奏被风推着晃 |
| 标题的"风" | 首屏大标题与所有区块标题 | `main.js` 把标题按字拆成 `.wind-char`，每个字错开 0.14 秒缓慢起伏 |

**风筝怎么动**：三层各管一件事——`.sky-kite` 外层跑 `kiteDrift`（19 秒的持续漂移），内层 `svg` 跑 `kiteEnter`（入场），`.kite-body` / `.kite-tail` / `.kite-string` 各跑各的（倾斜、甩尾、虚线流动）。分在四个元素上，是为了让 `transform` 互不覆盖——写在同一个元素上，后一个动画会直接顶掉前一个。

**鼠标跟随**：鼠标在页面里移动时，所有风筝会整体偏一点（`translate` 属性，与 `transform` 动画是两条独立的线）。近处的主风筝最多偏 7px，远处的只偏 3px，形成轻微的视差；`main.js` 把鼠标位置换算成 -1 ~ 1 写进 `--kx` / `--ky`，CSS 各自乘系数。

**兜底**：入场动画的起始帧是透明的，万一动画一帧都没推进（老内核、页面在后台被节流），风筝会永久停在透明状态。`main.js` 在 3.4 秒后给 `<html>` 打上 `data-kite-settled`，CSS 强制回到可见终态；正常浏览器这时飞入早结束了，这条规则不产生任何视觉变化。


**草地怎么动**：三层草叶各一张 100% 高度平铺的 SVG，分别设了不同的层高、颜色深浅、流动周期（150s / 105s / 72s）与摇摆周期（12s / 8.5s / 6.2s）——越靠近视点的草晃得越快，形成视差。进入视口时 `main.js` 给 `.grass-field` 加 `is-grown`，三层按 0s / 0.2s / 0.4s 依次从页脚下方"长"出来；`sway` 让草叶整体顺风歪斜，`flow` 让草浪横向缓慢流动。

标题拆字后仍保留 `aria-label`，读屏软件按整句朗读，不会读成单个字。

### 4. 动效原则

- 进场：`opacity` + `translateY(26px)`，1.15 秒，一次到位，不做弹跳。
- 卡片悬浮：上浮 5px + 一层极淡暖光（`radial-gradient` 跟随鼠标），不刺眼。
- 系统开启「减少动态效果」时，所有关键帧动画自动停止，内容照常显示。

---

## 三、本地预览

因为 AI 面板的**截图功能需要安全上下文**（`http://localhost` 或 `https://`），
不要直接双击 `.html` 打开，起一个本地服务。

### 方式一：双击 `start-preview.bat`（推荐）

双击后会自动检测 Python、启动服务，并在窗口里**打印两个地址**：

```
This PC     : http://127.0.0.1:5500/index.html     ← 本机浏览器用这个
Phone / LAN : http://10.102.13.140:5500/index.html ← 手机/其他电脑用这个
```

窗口不要关，关掉就等于停服务。端口被别的程序占用了，脚本会直接提示，并支持换端口：`start-preview.bat 5600`。

### 方式二：命令行

```bash
python -m http.server 5500 --bind 0.0.0.0
```

`--bind 0.0.0.0` 不能省。默认的 `python -m http.server 5500` 只绑定 `127.0.0.1`，
换设备（手机、另一台电脑）访问会连不上。

### 地址怎么选（这是最容易踩的一点）

| 访问设备 | 该用的地址 | 为什么 |
| --- | --- | --- |
| 这台电脑自己的浏览器 | `http://127.0.0.1:5500/` | `127.0.0.1` 就是「本机自己」 |
| 手机 / 另一台电脑 | `http://<本机局域网IP>:5500/` | 在手机上打开 `127.0.0.1` 等于访问手机自己，必然打不开 |
| 已部署到 GitHub Pages | `https://<用户名>.github.io/<仓库名>/` | 不再依赖本地服务 |

> **`127.0.0.1` 和 `localhost` 只对本机有效**，这是协议规定，不是配置问题。
> 想让别的设备打开，必须用局域网 IP，并且两台设备在同一个网络里；
> 校园网/公共 WiFi 若开启了「客户端隔离」，同网段设备之间也互相访问不到，
> 这种情况改用手机热点，或直接部署到 GitHub Pages。

> AI 面板的截图功能只在 `127.0.0.1` / `localhost` 下可用（局域网 IP 不属于安全上下文，
> 浏览器会拒绝屏幕捕获），所以调试用本机地址，给同学看再用局域网地址。

---

## 四、把内容换成你自己的（重要）

全站用的是占位信息，**上线前请逐项替换**：

| 要改的东西 | 位置 | 说明 |
| --- | --- | --- |
| 名字 `纸鸢` / `Paper Kite` | 各页 `.brand`、`.hero-title`、页脚、`<title>` | 全局搜索 `纸鸢` 与 `Paper Kite` |
| 联系方式 | 各页 `.foot-col` Contact 栏、正文链接 | 已清理：页脚 Email 与微信行已删除，仅保留 GitHub；正文邮件入口已改指 GitHub 主页 `https://github.com/kiteinthelight` |
| GitHub 地址 | 各页导航右侧按钮与页脚 | 已指向本仓库 `https://github.com/kiteinthelight/career-backend-evidence` |
| 学校/专业/年级 | `index.html` 的 `.hero-status`、`about.html` 的 `.fact-list` | 目前是闽南师范大学 2026 级软件工程 |
| 技能条数值 | `skills.html` 的 `<i style="width: 82%">` | 同时改旁边显示的百分比文字 |
| 项目卡片 | `works.html` 的 `.work-card` | 每张卡有 `data-cat`（分类筛选依据） |
| 竞赛荣誉 | `works.html` 的 `.award` | 那几条是示例，换成你真实的经历 |
| 首页主视觉 | `assets/img/hero-kite.jpg` | 换成你自己的照片；CSS 里改 `--hero` 或直接替换同名文件即可 |
| 草稿文章 | `writing.html` 的 `.post.is-draft` | 有五篇挂着「未发布」，没有正文可跳 |

> 提示：用 VS Code 的全局搜索（Ctrl+Shift+F）搜 `纸鸢`、`Paper Kite`、`data-placeholder` 能一次找全。

### 关于「点了没反应的链接」

项目卡片上的「案例详情」、`writing.html` 里那几篇草稿，现在都还没有真实地址（页脚联系方式已只保留 GitHub 链接）。
以前它们被点开时，要么跳回页面顶部，要么新开一个空白标签页 —— 看着就像链接坏了。

所以全站这些 `<a>` 上都带了一个标记（GitHub 链接与联系区已清理并移除了对应标记，下面是草稿文章占位的示例）：

```html
<a class="post is-draft" data-placeholder="这篇还在写，写完才会放出来" href="#">
```

`assets/js/main.js` 里的 `initPlaceholders()` 会把点击拦下来，在屏幕底部浮一条说明，告诉你缺的是什么，
而不是让链接装死。鼠标移上去光标也会变成「帮助」形状，先给一点暗示。

**你把真实地址填进去以后，顺手把 `data-placeholder` 这个属性删掉**，它就恢复成正常链接了。
GitHub 地址与联系区已按此处理；其余占位仅剩「未发布文章」（`writing.html` 5 处）与「案例详情页」（`works.html` 1 处）共 6 处 HTML 属性，另有 `assets/js/main.js`、`assets/css/style.css` 中的逻辑引用与 README 说明文字，可用 VS Code 全局搜索 `data-placeholder` 一次找全。


---

## 五、新增内容

### 1. 新增一个作品卡片

在 `works.html` 的 `.work-grid` 里复制一张卡片，改三处：

```html
<article class="card work-card reveal" data-cat="web">   <!-- data-cat: mini / algo / web / course -->
  <div class="work-cover">
    <span class="badge">状态标签</span>
    <span class="glyph">大字标题</span>
  </div>
  <div class="work-body">
    <h3 class="card-title">项目名</h3>
    <p class="card-desc">两句话讲清做了什么、你负责什么。</p>
    <div class="tags"><span class="tag">技术栈</span></div>
    <div class="work-links"><a href="仓库地址">源码 ↗</a></div>
  </div>
</article>
```

`data-cat` 与筛选栏的 `data-filter` 对应，可写多个（空格分隔），如 `data-cat="web course"`。
封面背景按 `3n+1 / 3n+2 / 3n+3` 自动轮换三种柔和配色（暖沙 / 天空 / 淡青），不需要额外设置。

### 2. 新增一篇文章

1. 复制 `posts/2026-11-miniprogram-cloud.html`，重命名为 `posts/2026-12-你的标题.html`；
2. 改标题、`.article-meta` 里的日期、`.article` 里的正文（`<h2>` `<p>` `<pre><code>` 直接写）；
3. 在 `writing.html` 的 `.post-list` 里复制一条 `.post`，把 `href` 指向新文件；
4. 如果还没写完，给 `.post` 加上 `is-draft` 类，整行会淡一点并自动出现「草稿」小标。

正文排版样式在 `style.css` 的「12. 文章正文」一节，可自行调整行高与字号。

---

## 六、本地 AI 调试面板

### 1. 默认是隐藏的

访客态下 `ai-debug.js` 不会创建任何 DOM、不会发任何请求，页面上看不到任何调试痕迹。

| 操作 | 效果 |
| --- | --- |
| 地址后加 `?debug=1` | 开启调试面板（记在 localStorage，之后自动生效） |
| 地址后加 `?debug=0` | 关闭，回到访客态 |
| 点面板右上角 `×` | 同上，退出调试 |
| `Ctrl` + `` ` `` | 访客态下也可以用来唤出面板 |

> 演示给老师/同学看时，用不带参数的地址即可；自己要调样式时用 `?debug=1`。

### 2. 它做什么

- **一键截图**：点面板左下相机，选择「当前标签页」，自动截取页面画面（浏览器原生 Screen Capture API，不装插件）
- **看图分析**：把截图以 base64 发给本机 Ollama 的视觉模型，让它指出对齐、间距、溢出、对比度、层级问题
- **给出代码**：回答里的 ` ```css ` 代码块带两个按钮 ——「复制代码」与「注入试跑」
- **注入试跑**：直接把这段 CSS 注入当前页面，立刻看到效果；点输入框下方的「还原试跑样式」一键撤销
- **多轮对话**：带着页面结构上下文继续追问，适合逐步调样式
- **快捷键**：`Ctrl` + `` ` `` 开关面板，`Esc` 关闭

> 默认直连模式下，请求只发往你本机的 `localhost:11434`；通过 `npm start` 访问时，面板优先请求同源 `/api/ai/debug`，由后端转发到本机 Ollama，并把超时/降级日志写到本机 `server/logs/app.log`。只有你在 `assets/js/config.js` 显式填写了远程 `apiBase` 时，请求才会发往该后端。

### 3. 环境准备（一次性）

```bash
# 1) 安装 Ollama：https://ollama.com/download

# 2) 拉一个视觉模型（llava 约 4.7GB，轻量可选 moondream）
ollama pull llava

# 3) 允许浏览器跨域访问（关键，否则面板会报跨域错误）
#    macOS / Linux
OLLAMA_ORIGINS=* ollama serve
#    Windows PowerShell
$env:OLLAMA_ORIGINS="*"; ollama serve
```

### 4. 在面板里配置

打开面板 → `SETTINGS / 设置`：

- **Ollama 地址**：默认 `http://localhost:11434`
- **视觉模型**：点「检测连接」后会自动列出你本机已下载的模型，选 `llava` 或 `qwen2.5vl`
- **温度**：调 bug 建议 `0.2 – 0.5`
- **附带页面结构**：勾选后会把当前页面标题、区块类名、视口尺寸一并给模型，定位更准

### 5. 推荐用法

1. 点相机 → 截取页面（想截某个区域就用系统选择框框选）
2. 直接发送，或补一句：`只检查移动端布局，指出会溢出或重叠的地方`
3. 看它给出的 css 块 → 点「注入试跑」看效果 → 满意就点「复制代码」贴进 `style.css`

### 6. 已知限制（提前说清，省得踩坑）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 面板报跨域 / Failed to fetch | Ollama 默认只允许 localhost 来源 | 用 `OLLAMA_ORIGINS=* ollama serve` 重启 |
| 截图按钮报「不支持屏幕捕获」 | 用 `file://` 直接打开的页面 | 起本地服务，用 `http://localhost` 访问 |
| 模型返回 400 / 说看不懂图 | 选的是纯文本模型（如 `qwen2.5-coder`） | 换成 `llava` 等多模态模型 |
| 部署到 GitHub Pages 后面板连不上 | 混合内容 + 跨域 | Chrome/Edge 一般允许 `http://localhost`；Safari 会拦截。**建议本地调试、线上只做展示** |
| 第一次调用很慢 | 模型要加载进显存 | 等 10–30 秒，之后会快 |

---

## 七、部署到 GitHub Pages

### 方式 A：网页上传（最快，不用命令行）

1. 在 GitHub 新建仓库，名字建议 `你的用户名.github.io`（这样地址最短）；
2. 仓库页 → **Add file → Upload files**，把本项目**所有文件和文件夹**拖进去
   （注意要包含 `assets/`、`posts/` 和 `.nojekyll`）；
3. 提交后进入 **Settings → Pages**；
4. `Source` 选 **Deploy from a branch**，分支选 `main`，目录选 `/ (root)`，保存；
5. 等 1–2 分钟，访问 `https://你的用户名.github.io/仓库名/`。

### 方式 B：命令行（后续更新更方便）

```bash
git init
git add .
git commit -m "init: zhiyuan portfolio"
git branch -M main
git remote add origin https://github.com/你的用户名/你的仓库.git
git push -u origin main
```

然后同样在 **Settings → Pages** 里开启。

### 部署检查清单

- [ ] `.nojekyll` 已上传（否则 `_` 开头的文件会被忽略）
- [ ] 所有链接是相对路径，没有写死 `http://localhost`
- [ ] 邮箱、GitHub、名字都换成了自己的
- [ ] 手机打开一次，确认导航菜单与卡片单列正常
- [ ] `<title>` 与 `meta description` 改成了自己的
- [ ] 上线用的页面地址**不带** `?debug=1`

---

## 八、可以继续加的东西

按投入产出比排序，都是纯前端能做的：

1. **文章用 Markdown 写** —— 引入一个 20 行的 md 解析函数，把 `.article` 内容从字符串渲染
2. **作品详情页** —— 复制 `posts/` 下的模板，一项目一页，卡片链接过去
3. **换一款书法字体** —— 下载字体文件放 `assets/fonts/`，用 `@font-face` 注册后加进 `--serif` 栈首选
4. **多拍几张自己的照片** —— `assets/img/` 下按需增加，替换 `.work-cover` 的渐变背景
5. **访问统计** —— 接一个轻量统计脚本（如 Umami / 自建）
6. **站点地图** —— 手写 `sitemap.xml` 提交到 Google Search Console

---

## 九、说明

- 配色令牌集中在 `style.css` 顶部 `:root`，改 `--sun-deep` 就能整站换强调色。
- 字体全部用系统字体栈，不依赖 Google Fonts，国内访问不会卡在字体加载上。
- 首页主视觉 `assets/img/hero-kite.jpg` 由 AI 生成（1536×934，裁剪过水印），**建议换成你自己拍的照片**，
  构图要点：地平线偏低、天空占大面积、主体（风筝）在偏右位置，左侧留空放文字。
- 已适配 `prefers-reduced-motion`（系统开启「减少动态效果」时自动关闭动画）。
- 内容与个人信息请自行替换后使用。
