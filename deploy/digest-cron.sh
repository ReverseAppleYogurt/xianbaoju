#!/usr/bin/env bash
# 每天 08:00（UTC+8）发送「今日精选」邮件（scripts/send-digest.mjs）。
#
# 安装约定（与 worker-cron.sh / stats-cron.sh 一致）：
#   - 独立文件 /etc/cron.d/xianbaoju-digest，避免给主 cron.d 加 CRON_TZ 影响其它任务：
#       SHELL=/bin/bash
#       PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#       CRON_TZ=Asia/Shanghai
#       0 8 * * * root /srv/xianbaoju/deploy/digest-cron.sh >> /var/log/xianbaoju-digest.log 2>&1
#   - 脚本在宿主执行（不是容器内）：DB 路径默认 /srv/xianbaoju/data/zhxb.db，
#     node 用宿主安装的 /usr/local/bin/node（与 worker-cron.sh 同款探测顺序）。
#   - 日志 /var/log/xianbaoju-digest.log 已被 logrotate-xianbaoju 的 xianbaoju-*.log 通配覆盖。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
LOCK=/var/lock/xianbaoju-digest.lock

# node 探测：优先显式 NODE_BIN，其次 PATH，再退回常见安装位置
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [ -x /usr/local/bin/node ]; then
    NODE_BIN=/usr/local/bin/node
  elif [ -x /usr/bin/node ]; then
    NODE_BIN=/usr/bin/node
  else
    echo "$(date -Is) 找不到 node，无法发送每日精选" >&2
    exit 1
  fi
fi

if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建邮件锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮每日精选仍在发送，跳过本轮"
  exit 0
fi

cd "$APP_DIR"
# ENV_FILE / DB_PATH / SITE_URL 全部显式传入：cron 环境不继承 shell 变量
DRY_RUN="${DRY_RUN:-}"
ARGS=()
if [ "$DRY_RUN" = "1" ]; then
  ARGS+=(--dry-run)
fi
ENV_FILE="$ENV_FILE" \
DB_PATH="${DB_PATH:-$APP_DIR/data/zhxb.db}" \
DIGEST_MAX_PER_RUN="${DIGEST_MAX_PER_RUN:-300}" \
"$NODE_BIN" --experimental-strip-types --no-warnings scripts/send-digest.mjs "${ARGS[@]}" 2>&1 | sed "s/^/$(date -Is) /"
