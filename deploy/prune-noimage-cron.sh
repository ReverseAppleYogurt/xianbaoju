#!/bin/bash
# 每日无图帖清理（定时挂载用，见 /etc/cron.d/xianbaoju）
# - 脚本放宿主机持久目录 /srv/xianbaoju/deploy/，蓝绿 active 容器重建会丢容器内副本，
#   所以每次先把脚本 cp 进当前 active 容器再执行。
# - flock 防与自身/部署重入；DB 走挂载卷 /app/data（两容器共享同一份库）。
# - 备份轮转由脚本内 --keep-backups 3 控制，磁盘占用封顶 ~1GB。
set -u
# 锁文件放 root-owned /var/lib/xianbaoju（755），避免世界可写固定路径被低权用户预置符号链接劫持
LOCK=/var/lib/xianbaoju/prune-noimage.lock
DEPLOY_DIR=/srv/xianbaoju/deploy
LOG_PREFIX="[prune-noimage-cron]"

exec 9>"$LOCK"
if ! flock -n 9; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) 已有实例在运行，跳过"
  exit 0
fi

ACTIVE_FILE=/var/lib/xianbaoju/bluegreen.active
if [ ! -f "$ACTIVE_FILE" ]; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) 找不到 $ACTIVE_FILE，跳过"
  exit 1
fi
CONTAINER=$(cut -d'|' -f1 "$ACTIVE_FILE")
if [ -z "$CONTAINER" ]; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) active 容器名为空，跳过"
  exit 1
fi
if ! sudo docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) 容器 $CONTAINER 不存在，跳过"
  exit 1
fi

echo "$LOG_PREFIX $(date -u +%FT%TZ) start active=$CONTAINER"
sudo docker cp "$DEPLOY_DIR/prune-noimage-posts.mjs" "$CONTAINER:/app/prune-noimage-posts.mjs" >/dev/null
sudo docker exec -w /app -e DB_PATH=/app/data/zhxb.db "$CONTAINER" \
  node prune-noimage-posts.mjs --apply --keep-backups 3 2>&1
RC=$?
echo "$LOG_PREFIX $(date -u +%FT%TZ) done rc=$RC"
exit $RC
