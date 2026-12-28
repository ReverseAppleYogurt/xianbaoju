#!/usr/bin/env bash
# 每天 03:10（UTC+8）由 cron 调用：重算前一天的统计日聚合（stat_events -> stat_daily）。
#
# 安装约定（与 worker-cron.sh / health-cron.sh 一致）：
#   - 由 setup-server.sh 统一 chmod +x "$APP_DIR"/deploy/*.sh；单独落盘后执行同样授权即可。
#   - 推荐独立文件 /etc/cron.d/xianbaoju-stats，避免给主 cron.d 加 CRON_TZ 影响其它任务：
#       SHELL=/bin/bash
#       PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#       CRON_TZ=Asia/Shanghai
#       10 3 * * * root /srv/xianbaoju/deploy/stats-cron.sh >> /var/log/xianbaoju-stats.log 2>&1
#   - 若只能追加到现有 /etc/cron.d/xianbaoju（6 字段含 root、无 TZ 行）：宿主 TZ=Asia/Shanghai
#     时同样写 "10 3 * * * root ..."；宿主 TZ=UTC 时改 "10 19 * * * root ..."（19:10 UTC = 次日 03:10 CST）。
#     脚本内部按 UTC+8 算「昨天」，两种写法聚合的目标日一致。
#   - 日志 /var/log/xianbaoju-stats.log 已被 deploy/logrotate-xianbaoju 的 xianbaoju-*.log 通配覆盖。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
LOCK=/var/lock/xianbaoju-stats.lock
NODE_BIN="${NODE_BIN:-/usr/local/bin/node}"

# 锁创建失败是配置故障，显式失败；flock busy 才是正常跳过（同 worker-cron.sh）。
if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建统计锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮统计聚合仍在进行，跳过本轮"
  exit 0
fi

# DB_PATH / TZ_OFFSET 走 .env.local，不写进 crontab；留空时脚本内默认 data/zhxb.db 与 UTC+8。
# .env.local 可能带 CRLF（Windows 手工编辑），取值后统一 tr -d '\r' 去回车（与 activities-prune-cron.sh 同口径）。
DB_FROM_ENV="$(awk '/^DB_PATH=/{sub(/^DB_PATH=/, ""); print; exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
TZ_FROM_ENV="$(awk '/^TZ_OFFSET=/{sub(/^TZ_OFFSET=/, ""); print; exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
# .env.local 给容器写的是 /app/data/zhxb.db；cron 在宿主机执行，必须映射回挂载目录，
# 否则 node 会报 "找不到 /app/data/zhxb.db"（2026-11-19 线上实测）。
case "$DB_FROM_ENV" in
  /app/data/*) DB_FROM_ENV="$APP_DIR/data/${DB_FROM_ENV#/app/data/}" ;;
esac
if [ -n "$DB_FROM_ENV" ]; then export DB_PATH="$DB_FROM_ENV"; fi
if [ -n "$TZ_FROM_ENV" ]; then export TZ_OFFSET="$TZ_FROM_ENV"; fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "$(date -Is) 找不到 node（$NODE_BIN），跳过统计日聚合" >&2
  exit 1
fi

# 默认 DB_PATH 是相对路径，必须先切到 APP_DIR，否则会落到 cron 的 cwd。
cd "$APP_DIR"
echo "$(date -Is) 触发统计日聚合"
# 不 || true 吞失败：node 的非零退出要留给 cron 日志（与 worker-cron.sh 同口径）。
"$NODE_BIN" scripts/aggregate-stats.mjs

# 明细保留期清理（默认 180 天，STAT_RETENTION_DAYS 可覆盖；分批删防锁库）。
# stat_daily 日聚合已落盘，趋势图不受影响；后台面板最长窗口 90 天。
echo "$(date -Is) 触发明细保留期清理"
"$NODE_BIN" scripts/prune-stat-events.mjs
