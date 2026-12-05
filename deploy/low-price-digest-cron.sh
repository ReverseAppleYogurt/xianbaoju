#!/usr/bin/env bash
# 每天 19:00（Asia/Shanghai）把最低价榜第一名标题 + 站内链接发到 QQ 群。
#
# **在 web 容器内执行**：宿主 node_modules 不完整，且 .env.local 由 compose env_file 注入容器。
# 不通过 docker exec -e 传 ONEBOT_TOKEN：token 只能来自容器环境，不能出现在 ps 参数里。
#
# 安装约定：独立 cron.d /etc/cron.d/xianbaoju-low-price-digest
#   SHELL=/bin/bash
#   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#   CRON_TZ=Asia/Shanghai
#   0 19 * * * root /srv/xianbaoju/deploy/low-price-digest-cron.sh >> /var/log/xianbaoju-low-price-digest.log 2>&1
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
LOCK=/var/lock/xianbaoju-low-price-digest.lock
ACTIVE_FILE="$STATE_DIR/bluegreen.active"
SITE_URL="${LOW_PRICE_DIGEST_SITE_URL:-https://xianbaoju.com}"
DIGEST_SOURCE="${DIGEST_SOURCE:-cron}"

if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建推送锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮最低价推送仍在执行，跳过本轮"
  exit 0
fi

# 蓝绿：跟着当前 active 容器走，避免读到旧实例的库/环境。
CONTAINER="$(cut -d'|' -f1 "$ACTIVE_FILE" 2>/dev/null || true)"
[ -n "${CONTAINER:-}" ] || CONTAINER="ciying-web"

ARGS=()
if [ "${DRY_RUN:-}" = "1" ]; then
  ARGS+=(--dry-run)
fi
if [ "${FORCE:-}" = "1" ]; then
  ARGS+=(--force)
fi

docker exec -w /app \
  -e DB_PATH=/app/data/zhxb.db \
  -e SITE_URL="$SITE_URL" \
  -e DIGEST_SOURCE="$DIGEST_SOURCE" \
  "$CONTAINER" \
  node --experimental-strip-types low-price-digest/send-low-price-digest.mjs "${ARGS[@]}" 2>&1 \
  | sed "s/^/$(date -Is) /"
