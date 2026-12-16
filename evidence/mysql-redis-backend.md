# 业务后端文档：MySQL 8 + Redis 7 + Express（mysql-api）

> 日期：2026-12-16（实测日）。本服务复用“纸鸢作品集”项目仓库，新增一套面向「漳州小绿行」校园出行域的业务后端：`mysql-api/`，由 Docker Compose 编排 MySQL 8 + Redis 7 + API 三个容器。

## 1. 架构与请求链路

```text
浏览器 / curl / 压测脚本
        │ HTTP :3001
        ▼
┌──────────────────────────────────────────────┐
│ zhanglv-api（Node 22 / Express 4 / mysql2）   │
│  ├─ 请求日志中间件（request_id + JSONL 日志）  │
│  ├─ GET  /api/health     → MySQL SELECT 1    │
│  │                         Redis PING         │
│  │                         Ollama /api/tags   │
│  ├─ GET  /api/routes     → MySQL routes       │
│  ├─ GET  /api/trips      → Redis 缓存 → MySQL │
│  ├─ POST /api/reservations → MySQL 事务占座    │
│  └─ POST /api/assistant/tip → MySQL + Ollama  │
└───────┬───────────────────────┬──────────────┘
        │ 3306 (容器网络)        │ host.docker.internal:11434
        ▼                       ▼
  zhanglv-mysql (8.0)    宿主机 Ollama 0.40.22（qwen2.5:0.5b）
  zhanglv-redis (7-alpine)
```

- 模块分工：
  - `mysql-api/server.js`：路由、参数校验、统一错误处理、缓存读写与降级逻辑。
  - `mysql-api/db.js`：mysql2 连接池与事务封装（`withTransaction`）。
  - `mysql-api/cache.js`：Redis 客户端封装，连接失败自动降级为直查数据库。
  - `mysql-api/lib/ollama.js`：Ollama `/api/generate`、`/api/tags` 调用与 `OllamaError`。
  - `mysql-api/lib/logger.js`：JSONL 日志（`mysql-api/logs/app.log`，容器内 `/app/mysql-api/logs/app.log`）。
  - `mysql-api/scripts/seed.js`：合成演示数据生成（500 用户 / 50 线路 / 240000 班次 / 20000 预约 / 20000 上报）。
  - `scripts/bench-mysql-optimization.js`：索引与缓存优化实测，生成 `evidence/mysql-redis-optimization.md`。
  - `scripts/verify-mysql.js`：14 项接口验收，生成 `evidence/verification-mysql.md`。
- 容器编排：`docker-compose.yml`（默认 `mysql` / `redis` / `api`；旧 SQLite 服务保留在 profile `sqlite`）。
- 建表 SQL：`mysql-api/sql/01_schema.sql`（主键/外键/基线索引）、`mysql-api/sql/03_indexes.sql`（复合索引）。

## 2. 数据库设计（5 张核心业务表）

ER 关系说明（文字版）：

- `users` 1 ── N `reservations`：一个用户可有多条预约；`user_id` 外键。
- `shuttle_routes` 1 ── N `trips`：一条线路有多个班次；`route_id` 外键。
- `trips` 1 ── N `reservations`：一个班次有多个占座记录；`trip_id` 外键；唯一键 `(trip_id, seat_no)` 防止同一班次同座重复预约。
- `shuttle_routes` 1 ── N `crowd_reports`：一条线路有多条拥挤度上报；`user_id` 可空（支持匿名上报）。
- `users` N ── 1 `crowd_reports`（可空）：上报用户。

| 表 | 主键 | 关键字段（类型） | 索引 / 约束 | 说明 |
| --- | --- | --- | --- | --- |
| `users` | `id BIGINT UNSIGNED AUTO_INCREMENT` | `student_no VARCHAR(20) NOT NULL`、`nickname VARCHAR(50)`、`role ENUM('student','driver','admin')`、`created_at DATETIME(3)` | `UNIQUE uk_users_student_no(student_no)` | 用户/角色 |
| `shuttle_routes` | `id INT UNSIGNED AUTO_INCREMENT` | `code VARCHAR(16)`、`name VARCHAR(64)`、`origin/destination VARCHAR(64)`、`kind ENUM('shuttle','commute','weekend','city_bus')`、`distance_km DECIMAL(5,2)` | `UNIQUE uk_routes_code(code)`、`KEY idx_routes_kind(kind)` | 四类校园交通线路 |
| `trips` | `id BIGINT UNSIGNED AUTO_INCREMENT` | `route_id INT UNSIGNED NOT NULL`、`depart_at DATETIME NOT NULL`、`capacity SMALLINT UNSIGNED`、`status ENUM('scheduled','full','cancelled')`、`created_at DATETIME(3)` | `KEY idx_trips_route_fk(route_id)`、FK→`shuttle_routes(id)`、`CHECK capacity BETWEEN 1 AND 200`；优化后新增 `idx_trips_route_depart(route_id, depart_at)` | 班次（优化目标表） |
| `reservations` | `id BIGINT UNSIGNED AUTO_INCREMENT` | `user_id BIGINT UNSIGNED`、`trip_id BIGINT UNSIGNED`、`seat_no SMALLINT UNSIGNED`、`status ENUM('booked','cancelled','boarded')`、`created_at DATETIME(3)` | `UNIQUE uk_reservations_trip_seat(trip_id, seat_no)`、`KEY idx_reservations_user_fk(user_id)`、FK→users/trips；优化后新增 `idx_reservations_user_created(user_id, created_at)` | 预约占座 |
| `crowd_reports` | `id BIGINT UNSIGNED AUTO_INCREMENT` | `route_id INT UNSIGNED`、`user_id BIGINT UNSIGNED NULL`、`level TINYINT UNSIGNED`、`note VARCHAR(200)`、`reported_at DATETIME` | `KEY idx_reports_route_fk(route_id)`、`KEY idx_reports_user_fk(user_id)`、FK→routes/users、`CHECK level BETWEEN 1 AND 5`；优化后新增 `idx_reports_route_reported(route_id, reported_at)` | 拥挤度众包上报 |

建表 SQL 全文见 `mysql-api/sql/01_schema.sql`；数据为 `seed.js` 生成的合成演示数据（非真实运营数据）。

## 3. 核心接口文档

通用约定：

- Base URL（本机）：`http://127.0.0.1:3001`；容器网络内：`http://api:3001`。
- 响应均含 `request_id`；响应头 `X-Request-Id` 与日志中的 `request_id` 一致。
- 错误统一为 `{ ok:false, request_id, error:{ code, message, retryable, details } }`。
- 校验失败返回 `400 VALIDATION_ERROR`；资源不存在 `404`；冲突 `409`；业务错误码见各接口。

### 接口 1（核心）：`GET /api/trips` —— 按线路与日期查询班次（含 Redis 缓存）

| 项目 | 内容 |
| --- | --- |
| 路径 | `/api/trips` |
| 方法 | `GET` |
| 请求参数 | `route_id`（必填，正整数）；`date`（选填，`YYYY-MM-DD`，默认东八区当天）；`limit`（选填，1–50，默认 20）；`nocache=1`（选填，强制跳过缓存回源） |
| 返回字段 | `ok`、`request_id`、`data[]`：`id, route_id, route_name, depart_at, capacity, status`；`meta`：`route_id, date, limit, count, cache(hit/miss/bypass), db_ms` |
| 缓存 | key=`trips:{route_id}:{date}:{limit}`，TTL 60s；响应头 `X-Cache: HIT / MISS / BYPASS` |
| 错误 | 400 `VALIDATION_ERROR`（`limit=999`、`route_id=abc`、非法日期） |

实测请求：

```bash
curl "http://127.0.0.1:3001/api/trips?route_id=7&date=2026-12-20&limit=3"
```

实测响应（2026-12-16，真实返回）：

```json
{
  "ok": true,
  "request_id": "req_8a4fcba20771",
  "data": [
    {
      "id": 29041,
      "route_id": 7,
      "route_name": "东门—博文楼摆渡",
      "depart_at": "2026-12-20 06:30:00",
      "capacity": 45,
      "status": "scheduled"
    },
    {
      "id": 29042,
      "route_id": 7,
      "route_name": "东门—博文楼摆渡",
      "depart_at": "2026-12-20 06:45:00",
      "capacity": 45,
      "status": "scheduled"
    },
    {
      "id": 29043,
      "route_id": 7,
      "route_name": "东门—博文楼摆渡",
      "depart_at": "2026-12-20 07:00:00",
      "capacity": 45,
      "status": "scheduled"
    }
  ],
  "meta": {
    "route_id": 7,
    "date": "2026-12-20",
    "limit": 3,
    "count": 3,
    "cache": "miss",
    "db_ms": 4.9
  }
}
```

### 接口 2（核心）：`POST /api/reservations` —— 预约占座（事务 + 防超卖）

| 项目 | 内容 |
| --- | --- |
| 路径 | `/api/reservations` |
| 方法 | `POST` |
| 请求体 | `{ "user_id": 3, "trip_id": 29041, "seat_no": 31 }`（均为正整数；`seat_no` 1–200 且不超过班次核载） |
| 处理逻辑 | 事务内 `SELECT ... FOR UPDATE` 锁班次行 → 校验 `status='scheduled'` → 统计已约人数 `< capacity` → 插入预约（唯一键兜底同座重复）→ 提交 |
| 成功返回 | 201 `{ ok:true, request_id, data:{ id, user_id, trip_id, seat_no, status:"booked", created_at } }` |
| 错误 | 400 `VALIDATION_ERROR`；404 `TRIP_NOT_FOUND` / `USER_NOT_FOUND`；409 `TRIP_NOT_BOOKABLE` / `TRIP_FULL` / `SEAT_TAKEN` |

实测请求与响应（`evidence/verification-mysql.md` #9/#10/#11）：

```bash
curl -X POST http://127.0.0.1:3001/api/reservations \
  -H "Content-Type: application/json" \
  -d '{"user_id":3,"trip_id":29041,"seat_no":29}'
```

```json
{
  "ok": true,
  "request_id": "req_3e23dfd87079",
  "data": {
    "id": 20001,
    "user_id": 3,
    "trip_id": 29041,
    "seat_no": 29,
    "status": "booked",
    "created_at": "2026-12-16 02:29:41"
  }
}
```

重复同座实测返回：`HTTP 409`，`error.code = "SEAT_TAKEN"`，服务保持运行（修复了 Express 4 async 路由未捕获 rejection 导致进程退出的问题，见 §5）。

### 接口 3（核心）：`POST /api/assistant/tip` —— 本地 Ollama 生成候车建议（含超时降级）

| 项目 | 内容 |
| --- | --- |
| 路径 | `/api/assistant/tip` |
| 方法 | `POST` |
| 请求体 | `{ "route_id": 7, "date": "2026-12-20", "question": "早上第一节课在博文楼，几点出门？" }`（`question` 选填，≤300 字） |
| 返回字段（成功 200） | `ok, request_id, model, answer, latency_ms, context:{route, date, next_trips[5]}, fallback:null` |
| 返回字段（降级 503/504） | `ok:false, request_id, error:{code, message, retryable, details}, latency_ms, fallback:{mode:"rule", suggestion}, context` |
| 错误码 | 404 `ROUTE_NOT_FOUND`；503 `OLLAMA_UNAVAILABLE`；504 `OLLAMA_TIMEOUT`；502 `OLLAMA_HTTP_ERROR` / `OLLAMA_EMPTY_RESPONSE` |
| 超时 | `OLLAMA_TIMEOUT_MS` 默认 90000（本机 CPU 冷启动模型较慢，实测暖机后约 0.3 s；详见 `evidence/ollama-integration.md`） |

实测成功响应（2026-12-16，容器内 API 访问宿主机 Ollama）：

```json
{
  "ok": true,
  "request_id": "req_05e49f8e51fa",
  "model": "qwen2.5:0.5b",
  "answer": "东门—博文楼摆渡：06:30出门，06:45、07:00、07:15、07:30各门下车。",
  "latency_ms": 303.5,
  "context": {
    "route": {
      "id": 7,
      "code": "S05",
      "name": "东门—博文楼摆渡",
      "origin": "东门候车点",
      "destination": "博文楼",
      "kind": "shuttle",
      "distance_km": "1.40"
    },
    "date": "2026-12-20",
    "next_trips": [
      { "id": 29041, "depart_at": "2026-12-20 06:30:00", "capacity": 45, "status": "scheduled" },
      { "id": 29042, "depart_at": "2026-12-20 06:45:00", "capacity": 45, "status": "scheduled" }
    ]
  },
  "fallback": null
}
```

（`context.next_trips` 实际返回 5 条，上面只摘录 2 条；完整响应见 `evidence/verification-mysql.md`。）

降级实测（Ollama 指向关闭端口 `59999` 的临时实例）：`HTTP 503`、`error.code=OLLAMA_UNAVAILABLE`、耗时 2.9 ms，`fallback.suggestion="「东门—博文楼摆渡」从 东门候车点 开往 博文楼，当天最近一班 06:30，末班 07:30。建议提前 10 分钟到站候车；详细分析暂不可用，请以站牌与现场调度为准。"`。

### 辅助接口：`GET /api/health` 与 `GET /api/routes`

- `GET /api/health`：返回 `db{status, version, database, counts}`、`redis{status, latency_ms}`、`ollama{status, reachable, models, model, latency_ms}`；MySQL 正常即返回 200，`status` 取 `ok`（Redis 与 Ollama 均正常）或 `degraded`。
- `GET /api/routes?limit=50&kind=shuttle&origin=江滨`：按类型/起点筛选线路，返回 `data[]`（`id, code, name, origin, destination, kind, distance_km, created_at`）。

## 4. 容器化与启动（本机已实测）

```bash
docker compose up -d --build       # 启动 mysql / redis / api 三容器
docker compose ps                  # 3 个 healthy（实际输出见 evidence/env-check-2026-12-16.txt）
npm run seed:mysql                 # 灌入合成数据（约 8.7 s）
npm run verify:mysql               # 14/14 通过
npm run bench:mysql                # 生成 evidence/mysql-redis-optimization.md
```

镜像准备说明：本机直连 Docker Hub 超时（`registry-1.docker.io` 连接被拒），因此通过可达镜像源拉取并打回本地 tag：

```bash
docker pull docker.m.daocloud.io/library/mysql:8.0        && docker tag docker.m.daocloud.io/library/mysql:8.0 mysql:8.0
docker pull docker.m.daocloud.io/library/redis:7-alpine   && docker tag docker.m.daocloud.io/library/redis:7-alpine redis:7-alpine
docker pull docker.m.daocloud.io/library/node:22-bookworm-slim && docker tag docker.m.daocloud.io/library/node:22-bookworm-slim node:22-bookworm-slim
```

`Dockerfile` 已移除 `# syntax=docker/dockerfile:1`（该指令会从 Docker Hub 拉取 buildkit 前端，在当前离线网络下会失败）。

## 5. 实测修复记录（工程化）

- **问题**：Express 4 不会捕获 `async` 路由函数抛出的 Promise rejection；首次测试重复座位时进程直接退出（日志：`Error: 班次 29041 的座位 29 已被占用 ... at async withTransaction`）。
- **修复**：增加 `wrap(fn)` 包装所有 async 路由，统一交给错误中间件；重建 api 容器后重复座位返回 `409 SEAT_TAKEN`，`/api/health` 仍为 200（`evidence/verification-mysql.md` #10、#14）。

## 6. 复现命令速查

```bash
docker compose up -d --build
npm run seed:mysql
curl -s http://127.0.0.1:3001/api/health
curl -s "http://127.0.0.1:3001/api/trips?route_id=7&date=2026-12-20&limit=20"
curl -s -X POST http://127.0.0.1:3001/api/reservations -H "Content-Type: application/json" -d '{"user_id":3,"trip_id":29041,"seat_no":32}'
curl -s -X POST http://127.0.0.1:3001/api/assistant/tip -H "Content-Type: application/json" -d '{"route_id":7,"date":"2026-12-20","question":"几点出门？"}'
npm run verify:mysql
npm run bench:mysql
docker compose logs --tail=50 api
```
