#!/usr/bin/env bash
# 每 1 分钟由 /etc/cron.d/xianbaoju 调用：只跑 cjx8 系源（HTML 列表源 + openapi），
# 让分钟级更新的内容尽快入库；其余源仍由 5 分钟的 worker-cron.sh 负责。
# 两个脚本共用 /var/lock/xianbaoju-worker.lock，避免与主通道叠加抓同一批 URL。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"

LOCK=/var/lock/xianbaoju-worker.lock
exec 9>"$LOCK" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  exit 0
fi

TOKEN="$(awk '/^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE")"
if [ -z "$TOKEN" ]; then
  echo "$(date -Is) 缺少 WORKER_TOKEN，跳过 cjx8 快采"
  exit 1
fi

echo "$(date -Is) 触发 cjx8 快采"
# 55s 上限：小于 cron 间隔，慢源自己会被截断，不让两轮叠在一起
curl -fsS --max-time 55 -X POST \
  -H "content-type: application/json" \
  -H "x-worker-token: $TOKEN" \
  -d '{"onlyCjx8":true}' \
  "http://127.0.0.1:3000/api/worker/run"
echo
