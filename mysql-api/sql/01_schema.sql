-- 漳州小绿行 · 后端核心业务库（MySQL 8.0）
-- 5 张核心业务表：users / shuttle_routes / trips / reservations / crowd_reports
-- 说明：本文件只建主键、唯一键、外键与必要的外键索引；
--       用于“优化前”的基线状态。复合索引在 sql/03_indexes.sql，或由 bench 脚本实测添加。
-- 数据口径：表结构来自漳州小绿行（校园摆渡/通勤/公交/反馈）业务域；
--           运行期灌入的数据为合成演示数据（seed.js 生成），不冒充真实运营数据。

CREATE DATABASE IF NOT EXISTS zhanglv
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
USE zhanglv;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '用户主键',
  student_no VARCHAR(20) NOT NULL COMMENT '学号/工号',
  nickname VARCHAR(50) NOT NULL COMMENT '昵称',
  role ENUM('student','driver','admin') NOT NULL DEFAULT 'student' COMMENT '角色',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_users_student_no (student_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户表';

CREATE TABLE IF NOT EXISTS shuttle_routes (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '线路主键',
  code VARCHAR(16) NOT NULL COMMENT '线路编码（S01/B32…）',
  name VARCHAR(64) NOT NULL COMMENT '线路名称',
  origin VARCHAR(64) NOT NULL COMMENT '起点',
  destination VARCHAR(64) NOT NULL COMMENT '终点',
  kind ENUM('shuttle','commute','weekend','city_bus') NOT NULL COMMENT '交通类型：校内摆渡/通勤班车/周末专线/城市公交',
  distance_km DECIMAL(5,2) NOT NULL COMMENT '里程（公里）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_routes_code (code),
  KEY idx_routes_kind (kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='线路表';

CREATE TABLE IF NOT EXISTS trips (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '班次主键',
  route_id INT UNSIGNED NOT NULL COMMENT '所属线路',
  depart_at DATETIME NOT NULL COMMENT '发车时间',
  capacity SMALLINT UNSIGNED NOT NULL DEFAULT 30 COMMENT '核载人数',
  status ENUM('scheduled','full','cancelled') NOT NULL DEFAULT 'scheduled' COMMENT '班次状态',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '创建时间',
  PRIMARY KEY (id),
  KEY idx_trips_route_fk (route_id),
  CONSTRAINT fk_trips_route FOREIGN KEY (route_id) REFERENCES shuttle_routes (id),
  CONSTRAINT ck_trips_capacity CHECK (capacity BETWEEN 1 AND 200)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='班次表（优化前：无 (route_id, depart_at) 复合索引）';

CREATE TABLE IF NOT EXISTS reservations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '预约占座主键',
  user_id BIGINT UNSIGNED NOT NULL COMMENT '预约用户',
  trip_id BIGINT UNSIGNED NOT NULL COMMENT '班次',
  seat_no SMALLINT UNSIGNED NOT NULL COMMENT '座位号（班次内唯一）',
  status ENUM('booked','cancelled','boarded') NOT NULL DEFAULT 'booked' COMMENT '预约状态',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_reservations_trip_seat (trip_id, seat_no),
  KEY idx_reservations_user_fk (user_id),
  CONSTRAINT fk_reservations_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_reservations_trip FOREIGN KEY (trip_id) REFERENCES trips (id),
  CONSTRAINT ck_reservations_seat CHECK (seat_no >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='预约表';

CREATE TABLE IF NOT EXISTS crowd_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '拥挤度上报主键',
  route_id INT UNSIGNED NOT NULL COMMENT '线路',
  user_id BIGINT UNSIGNED NULL COMMENT '上报用户（可为空：匿名上报）',
  level TINYINT UNSIGNED NOT NULL COMMENT '拥挤等级 1-5',
  note VARCHAR(200) NULL COMMENT '文字说明',
  reported_at DATETIME NOT NULL COMMENT '上报时间',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '写入时间',
  PRIMARY KEY (id),
  KEY idx_reports_route_fk (route_id),
  KEY idx_reports_user_fk (user_id),
  CONSTRAINT fk_reports_route FOREIGN KEY (route_id) REFERENCES shuttle_routes (id),
  CONSTRAINT fk_reports_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT ck_reports_level CHECK (level BETWEEN 1 AND 5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='拥挤度众包上报表';
