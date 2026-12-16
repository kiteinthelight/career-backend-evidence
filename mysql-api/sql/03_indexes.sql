-- 实测优化步骤：为高频查询补复合索引
-- 对应查询：
--   SELECT ... FROM trips WHERE route_id=? AND depart_at>=? AND depart_at<? ORDER BY depart_at LIMIT ?
-- 无复合索引时只能走 idx_trips_route_fk 扫该线路全部班次后 filesort；
-- 有复合索引 (route_id, depart_at) 可直接按序范围扫描并提前终止。
-- 执行方式：docker compose exec -T mysql mysql -uzhanglv -pzhanglv_pass zhanglv < mysql-api/sql/03_indexes.sql（zhanglv_pass 仅本地演示，生产请用环境变量覆盖）

USE zhanglv;

CREATE INDEX idx_trips_route_depart ON trips (route_id, depart_at);
CREATE INDEX idx_reservations_user_created ON reservations (user_id, created_at);
CREATE INDEX idx_reports_route_reported ON crowd_reports (route_id, reported_at);
