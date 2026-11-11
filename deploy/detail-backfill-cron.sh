#!/bin/bash
# cjx8 详情页「正文 + 标题 + 图片 + 链接」回填（生产用）：单轮最多 100 条、限速 2.5s+、只补不降级、单帖备份。
# 由 /etc/cron.d/xianbaoju 每天 05:10 调用一次（与 04:30 的图片回填错开，避免同一时段双份抓取触发 WAF）。
set -u
cd /srv/xianbaoju || exit 1

# 单实例：与图片回填用不同 lock（两者写不同表，可以并行，但各自不能重入）
LOCK=/var/lock/xianbaoju-detail-backfill.lock
exec 9>"$LOCK" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "[detail-backfill-cron] 已有实例在跑，跳过"
  exit 0
fi

NODE=/usr/local/bin/node
if [ ! -x "$NODE" ]; then
  NODE=$(command -v node 2>/dev/null || true)
fi
if [ -z "$NODE" ]; then
  # 「跳过」不是失败：exit 1 会让 cron 每早都记一条错误，掩盖真正的抓取失败
  echo "[detail-backfill-cron] 找不到 node，跳过本次"
  exit 0
fi

exec "$NODE" --experimental-strip-types scripts/cjx8-detail-backfill.mjs --limit 100 --apply
