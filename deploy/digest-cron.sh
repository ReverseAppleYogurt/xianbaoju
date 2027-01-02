#!/usr/bin/env bash
# 每天 08:00（UTC+8）发送「今日精选」邮件（scripts/send-digest.mjs）。
#
# **在 web 容器内执行**，不是在宿主：
#   - 脚本要 import src/lib（经由 loader 解析 .ts），依赖 ip2region / better-sqlite3 等
#     全部在镜像里；宿主 /srv/xianbaoju/node_modules 并不完整（实测缺 ip2region）。
#   - DB 路径是容器内 /app/data/zhxb.db（compose 把宿主 ./data 挂进来）。
#     与 deploy/prune-noimage-cron.sh 的 docker exec 模式一致。
#
# 安装约定：
#   - 独立文件 /etc/cron.d/xianbaoju-digest：
#       SHELL=/bin/bash
#       PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#       CRON_TZ=Asia/Shanghai
#       0 8 * * * root /srv/xianbaoju/deploy/digest-cron.sh >> /var/log/xianbaoju-digest.log 2>&1
#   - 日志 /var/log/xianbaoju-digest.log 已被 logrotate-xianbaoju 的 xianbaoju-*.log 覆盖。
#
# 邮件里的链接必须**当前可达**：HTTPS/443 已于 2026-12-04 上线，
# NEXT_PUBLIC_SITE_URL=https://xianbaoju.com；默认与其余三份 QQ/邮件 digest cron 一致走 https，
# 如需临时回退可显式设置 DIGEST_SITE_URL=http://xianbaoju.com。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
LOCK=/var/lock/xianbaoju-digest.lock
ACTIVE_FILE="$STATE_DIR/bluegreen.active"
MAX_PER_RUN="${DIGEST_MAX_PER_RUN:-300}"
SITE_URL="${DIGEST_SITE_URL:-https://xianbaoju.com}"

if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建邮件锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮每日精选仍在发送，跳过本轮"
  exit 0
fi

# 蓝绿：跟着当前 active 容器走，避免发到旧实例的库（同一份挂载其实一致，但保持一致更稳）
CONTAINER="$(cut -d'|' -f1 "$ACTIVE_FILE" 2>/dev/null || true)"
[ -n "${CONTAINER:-}" ] || CONTAINER="ciying-web"

ARGS=()
if [ "${DRY_RUN:-}" = "1" ]; then
  ARGS+=(--dry-run)
fi

docker exec -w /app \
  -e DB_PATH=/app/data/zhxb.db \
  -e SITE_URL="$SITE_URL" \
  -e DIGEST_MAX_PER_RUN="$MAX_PER_RUN" \
  "$CONTAINER" \
  node digest/send-digest.mjs "${ARGS[@]}" 2>&1 \
  | sed "s/^/$(date -Is) /"
