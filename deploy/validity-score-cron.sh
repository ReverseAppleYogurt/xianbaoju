#!/bin/bash
# 每日自动失效评分（替代人工巡检，见 scripts/score-post-validity.mjs）。
# - 脚本放宿主机持久目录 /srv/xianbaoju/deploy/，每次 cp 进 active 容器再执行
#   （蓝绿重建会丢容器内副本）。
# - flock 防重入；DB 走挂载卷 /app/data（web 与 web-g 共享同一份库）。
# - 备份轮转由脚本 --keep-backups 2 控制，磁盘占用封顶 ~800MB。
set -euo pipefail
# 锁文件放 root-owned /var/lib/xianbaoju（755），避免世界可写固定路径被低权用户预置符号链接劫持
LOCK=/var/lib/xianbaoju/validity-score.lock
LOG_PREFIX="[validity-score-cron]"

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
# cp/mkdir 失败必须硬退出：否则容器里可能还是旧版脚本，后续 exec 会拿旧逻辑静默跑过
if ! sudo docker exec "$CONTAINER" mkdir -p /app/src/lib >/dev/null; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) docker exec mkdir 失败，跳过评分" >&2
  exit 1
fi
if ! sudo docker cp /srv/xianbaoju/scripts/score-post-validity.mjs "$CONTAINER:/app/score-post-validity.mjs" >/dev/null; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) docker cp score-post-validity.mjs 失败，跳过评分" >&2
  exit 1
fi
# 评分权重与阈值在 src/lib/post-validity.ts（单一来源），脚本用 strip-types 直接引用它
if ! sudo docker cp /srv/xianbaoju/src/lib/post-validity.ts "$CONTAINER:/app/src/lib/post-validity.ts" >/dev/null; then
  echo "$LOG_PREFIX $(date -u +%FT%TZ) docker cp post-validity.ts 失败，跳过评分" >&2
  exit 1
fi
RC=0
sudo docker exec -w /app -e DB_PATH=/app/data/zhxb.db "$CONTAINER" \
  node --experimental-strip-types score-post-validity.mjs --apply --keep-backups 2 2>&1 || RC=$?
echo "$LOG_PREFIX $(date -u +%FT%TZ) done rc=$RC"
exit $RC
