# 职规赛成果包（成长赛道 · 后端开发工程师）· 2026-12-16

本包把「个人站点 + SQLite 证据链 + MySQL/Redis 业务后端 + 压测/故障实测 + 竞赛材料」整理为一个可转发的压缩包，所有数字均来自脚本真实运行输出，原始记录保存在 `evidence/raw/`。

## 1. 先看这 6 个文件（按优先级）

| 顺序 | 文件 | 用途 |
| --- | --- | --- |
| 1 | `evidence/screenshots/acceptance-2026-12-16.xlsx` | 验收总表 / Redis 击穿实测 / MySQL 504 实测 / PPT 配图索引 / k6 长时压测（5 个工作表，含公式） |
| 2 | `materials/redis-lock-one-pager.pdf` | Redis 分布式锁方案一页纸（可直接转发给团队；同目录有 `.html` 源文件） |
| 3 | `materials/ppt-p13-p19.md` | 成长赛道 PPT 文案：P13–P19 主文案 + P20 击穿 / P21 504 / P22 分布式锁与 k6 补充页 |
| 4 | `materials/career-report-body.md` | 生涯发展报告正文（现状、行动、问题与修复、成果证据、下一步） |
| 5 | `evidence/screenshots/` | 截图 15/16（获奖）、21–32（实测），逐张说明见 `acceptance-2026-12-16.md` |
| 6 | `evidence/` | 全部证据文档与 `raw/` 原始输出（JSON、命令 stdout） |

## 2. 关键实测结果（均由脚本实际运行产生）

- **索引与缓存**（`evidence/mysql-redis-optimization.md`）：MySQL 直连查询中位 3.112 ms → 0.746 ms（-76.0%）；HTTP 中位 4.766 → 2.038（有索引无缓存）→ 1.276 ms（缓存命中）；120 次缓存请求 HIT 120 次、错误 0。
- **Redis 热 key 击穿**（`evidence/redis-breakdown.md`）：100 并发 × 5 轮，无保护 500 次请求全 MISS、MySQL 实际查询 500 次；single-flight 单飞后 MISS 5 + COALESCED 495、MySQL 查询 5 次（-99.0%）；中位 838.14 → 824.25 ms（-1.7%，延迟降幅有限，主要收益是合并回源保护数据库）。
- **MySQL 查询超时 504**（`evidence/mysql-timeout-504.md`）：表锁阻塞下修复前 2511.4 ms 客户端 `TimeoutError` 无响应；修复后 813.1 ms 返回 HTTP 504 `MYSQL_TIMEOUT`（`timeout_ms=800`、`driver_code=PROTOCOL_SEQUENCE_TIMEOUT`）；解锁后恢复 200 / 4.5 ms / 20 条；不可达端口 4.5 ms 返回 503 `MYSQL_UNAVAILABLE`。
- **k6 长时压测**（`evidence/k6-breakdown-loadtest.md`）：k6 v2.4.0，4 模式 × 50 VU × 90s，TTL=3s，约 229 万请求、失败率 0%。每次过期回源 MySQL 次数：无保护 50 次/波（共 1500）；单实例 single-flight 1 次/波（共 30，-98.0%）；双实例仅进程内 single-flight 平均 1.9 / 最大 2 次/波（共 57）；双实例 + Redis 分布式锁回到 1 次/波（共 30，-47.4%），压测后无锁键残留。
- **Redis 主从切换**（`evidence/redis-lock-failover.md`）：锁已复制到从库（复制耗时 2 ms）后提升从库，锁仍在，`SET NX` 返回 nil；强制复制断链 + 提升新主后锁丢失，同波出现 2 个 leader、2 次 trips SQL，请求仍全部 200、20 条数据正确。
- **Redlock 三节点**（`evidence/redlock-verification.md`）：3 节点全存活与停 1 节点（2/3）均为 1 MISS / 9 LOCK_WAIT / 1 次 SQL；再停 1 节点（仅剩 1/3）记录 `cache_lock_unavailable` 10 条并降级到进程内 single-flight（2 MISS / 8 COALESCED / 2 次 SQL），请求全部 200、无锁残留。
- **回归**：`npm test` 27/27；`npm run verify:mysql` 14/14；Docker 三容器（API / MySQL 8 / Redis 7）healthy。

## 3. 包内结构

```
evidence/                 证据文档、raw 原始输出、screenshots（png/jpg/html/raw、验收 md 与 xlsx）
materials/                PPT 文案、生涯报告正文、Redis 锁一页纸 pdf/html
mysql-api/                Express 业务后端源码（含 singleflight-lock.js、redlock.js、lib/errors.js）
server/                   第一阶段 SQLite 站点服务源码（数据文件与日志已剔除）
scripts/                  压测/故障/验收脚本（bench、incident、exp、k6）
tests/                    node:test 单元测试（validation / mysql-core / redis-lock / redlock）
index.html 等站点页面    个人站点静态页与 assets/、posts/
docker-compose.yml        三容器编排（API / MySQL 8 / Redis 7）
Dockerfile、.env.example、package.json、package-lock.json
README.md                 项目总说明与完整证据索引
```

## 4. 复现命令

```bash
npm ci
docker compose up -d --build
npm test                              # 27/27
npm run verify:mysql                  # 14/14
npm run bench:mysql                   # evidence/mysql-redis-optimization.md
npm run bench:redis                   # evidence/redis-breakdown.md
npm run incident:mysql                # evidence/mysql-timeout-504.md
npm run exp:lock-failover             # evidence/redis-lock-failover.md
npm run exp:redlock                   # evidence/redlock-verification.md
npm run bench:k6                      # evidence/k6-breakdown-loadtest.md（需 k6 v2.4.0）
```

说明：k6 可执行文件 `k6.exe`（约 66 MB）未打入本包，`npm run bench:k6` 需要先下载 k6 v2.4.0 到 `.tools/k6/k6-v2.4.0-windows-amd64/k6.exe`（脚本默认路径）；其余脚本直接依赖本机 Docker Desktop。

## 5. 边界与转发提示

- 全部数据为本机 Docker Desktop 回环、合成种子数据（240000 班次 / 500 用户 / 50 线路）下的实测；击穿、504、主从切换、Redlock 均为受控实验（真实表锁 / 临时 Redis 容器 / 缩短 TTL），不代表生产高并发或真实故障分布。
- 未覆盖：Redis 缓存雪崩/穿透、Sentinel/Cluster 自动切主、时钟跳变/GC 停顿/锁续期、真实容器多副本滚动发布、Ollama 视觉模型链路；`mysql2` 查询超时不会取消服务端仍在执行的语句。
- 隐私提示：`evidence/screenshots/15-award-chuanzhibei.jpg`、`16-award-career-planning.jpg` 为证书照片，可能含姓名等个人信息，对外转发前请自行确认范围。
