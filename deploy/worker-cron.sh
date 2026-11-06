#!/usr/bin/env bash
# 每 5 分钟由 /etc/cron.d/xianbaoju 调用（免费的系统 cron）。
# 内置 setInterval 调度器已在 .env.local 用 DISABLE_SCHEDULER=1 关掉：
# 进程一停采集会静默停摆，而 /api/health 仍然返回 ok，所以必须由外部触发。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
TOKEN="$(awk '/^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE")"

if [ -z "$TOKEN" ]; then
  echo "$(date -Is) 缺少 WORKER_TOKEN，跳过采集"
  exit 1
fi

echo "$(date -Is) 触发采集"
curl -fsS --max-time 310 -X POST \
  -H "content-type: application/json" \
  -H "x-worker-token: $TOKEN" \
  -d '{}' \
  "http://127.0.0.1:3000/api/worker/run"
echo
