#!/usr/bin/env bash
# 每天 03:30（UTC+8）清理已用/过期验证码票据（U2 C6）。
#
# 与 stats-cron.sh / activities-prune-cron.sh 同范式：
#   - DB_PATH / TZ_OFFSET 从 .env.local 读取；容器路径 /app/data 映射回宿主机挂载目录；
#   - 独立 flock，避免与在线 backup/迁移并发；
#   - 失败退出码留给 cron 日志，不用 || true 吞掉。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
LOCK=/var/lock/xianbaoju-captcha-prune.lock
NODE_BIN="${NODE_BIN:-/usr/local/bin/node}"

if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建验证码清理锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮验证码清理仍在进行，跳过本轮"
  exit 0
fi

# .env.local 可能带 CRLF（Windows 手工编辑），取值后统一 tr -d '\r' 去回车（与 activities-prune-cron.sh 同口径）。
DB_FROM_ENV="$(awk '/^DB_PATH=/{sub(/^DB_PATH=/, ""); print; exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
TZ_FROM_ENV="$(awk '/^TZ_OFFSET=/{sub(/^TZ_OFFSET=/, ""); print; exit}' "$ENV_FILE" 2>/dev/null | tr -d '\r' || true)"
case "$DB_FROM_ENV" in
  /app/data/*) DB_FROM_ENV="$APP_DIR/data/${DB_FROM_ENV#/app/data/}" ;;
esac
if [ -n "$DB_FROM_ENV" ]; then export DB_PATH="$DB_FROM_ENV"; fi
if [ -n "$TZ_FROM_ENV" ]; then export TZ_OFFSET="$TZ_FROM_ENV"; fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "$(date -Is) 找不到 node（$NODE_BIN），跳过验证码清理" >&2
  exit 1
fi

cd "$APP_DIR"
echo "$(date -Is) 触发验证码票据清理"
"$NODE_BIN" scripts/prune-captchas.mjs --apply
