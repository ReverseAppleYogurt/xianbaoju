#!/usr/bin/env bash
# 每天 03:20（UTC+8）由 cron 调用：物理清理「已发布且超过保留期」的过期活动。
#
# 安装约定（与 stats-cron.sh 一致）：
#   - 由 setup-server.sh 统一 chmod +x "$APP_DIR"/deploy/*.sh；单独落盘后执行同样授权即可。
#   - 推荐独立文件 /etc/cron.d/xianbaoju-activities，避免给主 cron.d 加 CRON_TZ 影响其它任务：
#       SHELL=/bin/bash
#       PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#       CRON_TZ=Asia/Shanghai
#       20 3 * * * root /srv/xianbaoju/deploy/activities-prune-cron.sh >> /var/log/xianbaoju-activities-prune.log 2>&1
#   - 若只能追加到现有 /etc/cron.d/xianbaoju（6 字段含 root、无 TZ 行）：宿主 TZ=Asia/Shanghai
#     时写 "20 3 * * * root ..."；宿主 TZ=UTC 时写 "20 19 * * * root ..."。
#   - 日志 /var/log/xianbaoju-activities-prune.log 已被 logrotate-xianbaoju 通配覆盖。
#   - 紧急停清理：在 .env.local 设 ACTIVITIES_PRUNE_ENABLED=0 后无需 rebuild（cron 每次读文件）。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
LOCK=/var/lock/xianbaoju-activities-prune.lock
NODE_BIN="${NODE_BIN:-/usr/local/bin/node}"

if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建活动清理锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮活动清理仍在进行，跳过本轮"
  exit 0
fi

# Strip CRLF / surrounding spaces / inline comments: a hand-edited
# "ACTIVITIES_PRUNE_ENABLED=0\r" must not silently become a live kill switch.
read_env() {
  awk -v key="$1" '
    { sub(/\r$/, ""); line = $0; gsub(/^[[:space:]]+/, "", line) }
    index(line, key"=") == 1 {
      v = line
      sub("^"key"=", "", v)
      sub(/[[:space:]]*#.*$/, "", v)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
      print v
      exit
    }
  ' "$ENV_FILE" 2>/dev/null || true
}
DB_FROM_ENV="$(read_env DB_PATH)"
# TZ_OFFSET 约定见 src/lib/format.ts：8 / +08:00 / -05:30，不是裸分钟数 480。
TZ_FROM_ENV="$(read_env TZ_OFFSET)"
ENABLED_FROM_ENV="$(read_env ACTIVITIES_PRUNE_ENABLED)"
RETENTION_FROM_ENV="$(read_env ACTIVITIES_PRUNE_RETENTION_DAYS)"
# #71：快照压缩与份数封顶从 .env.local 读取，无需 rebuild（默认均关闭/7 天 TTL）。
COMPRESS_FROM_ENV="$(read_env ACTIVITIES_PRUNE_BACKUP_COMPRESS)"
KEEP_FROM_ENV="$(read_env ACTIVITIES_PRUNE_BACKUP_KEEP)"
# .env.local 给容器写的是 /app/data/zhxb.db；cron 在宿主机执行，必须映射回挂载目录。
case "$DB_FROM_ENV" in
  /app/data/*) DB_FROM_ENV="$APP_DIR/data/${DB_FROM_ENV#/app/data/}" ;;
esac
if [ -n "$DB_FROM_ENV" ]; then export DB_PATH="$DB_FROM_ENV"; fi
if [ -n "$TZ_FROM_ENV" ]; then export TZ_OFFSET="$TZ_FROM_ENV"; fi
if [ -n "$ENABLED_FROM_ENV" ]; then export ACTIVITIES_PRUNE_ENABLED="$ENABLED_FROM_ENV"; fi
if [ -n "$RETENTION_FROM_ENV" ]; then export ACTIVITIES_PRUNE_RETENTION_DAYS="$RETENTION_FROM_ENV"; fi
if [ -n "$COMPRESS_FROM_ENV" ]; then export ACTIVITIES_PRUNE_BACKUP_COMPRESS="$COMPRESS_FROM_ENV"; fi
if [ -n "$KEEP_FROM_ENV" ]; then export ACTIVITIES_PRUNE_BACKUP_KEEP="$KEEP_FROM_ENV"; fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "$(date -Is) 找不到 node（$NODE_BIN），跳过活动清理" >&2
  exit 1
fi

cd "$APP_DIR"
echo "$(date -Is) 触发已发布过期活动清理（保留期 ${ACTIVITIES_PRUNE_RETENTION_DAYS:-90} 天，启用=${ACTIVITIES_PRUNE_ENABLED:-1}，快照压缩=${ACTIVITIES_PRUNE_BACKUP_COMPRESS:-0}，份数上限=${ACTIVITIES_PRUNE_BACKUP_KEEP:-7天TTL}）"
# 不 || true 吞失败：node 的非零退出要留给 cron 日志（与 worker-cron.sh 同口径）。
"$NODE_BIN" scripts/auto-prune-activities.mjs --apply
