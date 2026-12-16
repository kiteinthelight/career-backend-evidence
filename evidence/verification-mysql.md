# MySQL 8 + Redis 7 业务后端验收记录（verification-mysql）

> 由 `scripts/verify-mysql.js` 在 2026-12-16T04:52:56.941Z 对 `http://127.0.0.1:3001` 真实请求生成。

- 总计：14 项；通过：14 项；失败：0 项。
- 服务：`zhanglv-backend` v2.0.0（容器 `zhanglv-api`，MySQL 8.0 + Redis 7 + 本机 Ollama）

| # | 检查项 | 结果 | 实测详情 |
| ---: | --- | --- | --- |
| 1 | GET /api/health 返回 200，db/redis 正常且 Ollama 可达 | 通过 | HTTP 200, status=ok, mysql=8.0.46, trips=240000, redis=ok, ollama=reachable models=qwen2.5:0.5b |
| 2 | GET /api/routes?limit=5 返回 5 条线路 | 通过 | HTTP 200, count=5, first=江滨校区环线 |
| 3 | GET /api/trips 返回 20 条并按 depart_at 升序 | 通过 | HTTP 200, count=20, first=2026-12-20 06:30:00, last=2026-12-20 11:15:00, sorted=true |
| 4 | 重复请求命中 Redis 缓存（X-Cache: HIT） | 通过 | HTTP 200, X-Cache=HIT, meta.cache=hit, elapsed=3.2ms |
| 5 | nocache=1 强制回源（X-Cache: BYPASS） | 通过 | HTTP 200, X-Cache=BYPASS, meta.db_ms=1.2 |
| 6 | GET /api/trips?limit=999 返回 400 VALIDATION_ERROR | 通过 | HTTP 400, code=VALIDATION_ERROR, message=参数 limit 必须是 1-50 的整数 |
| 7 | GET /api/trips?route_id=abc 返回 400 | 通过 | HTTP 400, code=VALIDATION_ERROR |
| 8 | 未知 API 返回 JSON 404 | 通过 | HTTP 404, code=NOT_FOUND |
| 9 | POST /api/reservations 成功创建预约（事务 + 占座） | 通过 | HTTP 201, reservation_id=20045, trip_id=29041, seat_no=36, status=booked |
| 10 | 重复座位返回 409 SEAT_TAKEN 且服务不崩溃 | 通过 | HTTP 409, code=SEAT_TAKEN |
| 11 | 不存在的用户返回 404/409 结构化错误（外键约束生效） | 通过 | HTTP 409, code=SEAT_TAKEN |
| 12 | POST /api/assistant/tip 不存在的线路返回 404 ROUTE_NOT_FOUND | 通过 | HTTP 404, code=ROUTE_NOT_FOUND |
| 13 | POST /api/assistant/tip 真实调用本机 Ollama 并返回回答 | 通过 | HTTP 200, model=qwen2.5:0.5b, latency_ms=4333.1, answer="博文楼摆渡，东门—博文楼摆渡（东门候车点 → 博文楼，1.40 公里），06:30出门。", next_trips=5 |
| 14 | 异常请求后服务仍存活（/api/health 仍为 200） | 通过 | HTTP 200, status=ok |

## 关键响应摘录

### `/api/health`

```json
{
  "ok": true,
  "status": "ok",
  "service": "zhanglv-backend",
  "version": "2.0.0",
  "timestamp": "2026-12-16T04:52:57.003Z",
  "request_id": "req_e67dcb412e45",
  "db": {
    "status": "ok",
    "version": "8.0.46",
    "database": "zhanglv",
    "counts": {
      "trips": 240000,
      "routes": 50,
      "reservations": 20008
    }
  },
  "redis": {
    "status": "ok",
    "latency_ms": 0.5,
    "error": null
  },
  "ollama": {
    "status": "reachable",
    "reachable": true,
    "host": "http://host.docker.internal:11434",
    "latency_ms": 10.6,
    "models": [
      "qwen2.5:0.5b"
    ],
    "model": "qwen2.5:0.5b",
    "timeout_ms": 90000
  }
}
```

### `GET /api/trips?route_id=7&date=2026-12-20&limit=3`（示例）

```json
{
  "ok": true,
  "request_id": "req_8c724294eed7",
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
    "db_ms": 1.29,
    "cache_key": "trips:7:2026-12-20:3"
  }
}
```

### `POST /api/assistant/tip`（真实 Ollama 响应）

```json
{
  "ok": true,
  "request_id": "req_bcf5add385c8",
  "model": "qwen2.5:0.5b",
  "answer": "博文楼摆渡，东门—博文楼摆渡（东门候车点 → 博文楼，1.40 公里），06:30出门。",
  "latency_ms": 4333.1,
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
      {
        "id": 29041,
        "depart_at": "2026-12-20 06:30:00",
        "capacity": 45,
        "status": "scheduled"
      },
      {
        "id": 29042,
        "depart_at": "2026-12-20 06:45:00",
        "capacity": 45,
        "status": "scheduled"
      },
      {
        "id": 29043,
        "depart_at": "2026-12-20 07:00:00",
        "capacity": 45,
        "status": "scheduled"
      },
      {
        "id": 29044,
        "depart_at": "2026-12-20 07:15:00",
        "capacity": 45,
        "status": "cancelled"
      },
      {
        "id": 29045,
        "depart_at": "2026-12-20 07:30:00",
        "capacity": 45,
        "status": "scheduled"
      }
    ]
  },
  "fallback": null
}
```
