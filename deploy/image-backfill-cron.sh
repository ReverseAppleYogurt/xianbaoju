#!/bin/bash
# cjx8 详情页图片回填（生产用）：限速 2.5–3.7s、单轮最多 100 条、只填空值、单帖备份。
# 由 /etc/cron.d/xianbaoju-backfill 每天调用一次，避免一次抓太多触发 WAF。
set -u
cd /srv/xianbaoju || exit 1

# 单实例：每日 cron 与手工批量可能撞车，两个进程会抓同一批 URL（WAF 概率翻倍）
LOCK=/var/lock/xianbaoju-backfill.lock
exec 9>"$LOCK" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "[backfill-cron] 已有实例在跑，跳过"
  exit 0
fi

NODE=/usr/local/bin/node
if [ ! -x "$NODE" ]; then
  NODE=$(command -v node 2>/dev/null || true)
fi
if [ -z "$NODE" ]; then
  echo "[backfill-cron] 找不到 node，跳过本次"
  exit 1
fi

exec "$NODE" --experimental-strip-types scripts/cjx8-image-backfill.mjs --limit 100 --apply
