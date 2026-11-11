#!/usr/bin/env bash
# 每 5 分钟由 /etc/cron.d/xianbaoju 调用（免费的系统 cron）。
# 内置 setInterval 调度器已在 .env.local 用 DISABLE_SCHEDULER=1 关掉：
# 进程一停采集会静默停摆，而 /api/health 仍然返回 ok，所以必须由外部触发。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"

# 单实例：一次全量可能跑 1–3 分钟，与 1 分钟的 cjx8 快通道共用同一把锁，
# 避免两轮采集叠加成「重复抓同一批 URL + 并发写 SQLite」。
LOCK=/var/lock/xianbaoju-worker.lock
exec 9>"$LOCK" 2>/dev/null || true
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮采集仍在进行，跳过本轮"
  exit 0
fi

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
