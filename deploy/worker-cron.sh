#!/usr/bin/env bash
# 每 5 分钟由 /etc/cron.d/xianbaoju 调用（免费的系统 cron）。
# 内置 setInterval 调度器已在 .env.local 用 DISABLE_SCHEDULER=1 关掉：
# 进程一停采集会静默停摆，而 /api/health 仍然返回 ok，所以必须由外部触发。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"

# 单实例：一次全量可能跑 1–2 分钟，防止两轮主通道叠加。
# 与 cjx8 快通道用**不同的锁**：两者源集合不重叠（主通道排除 cjx8），
# 共用一把锁会让每分钟的快轮把 5 分钟主轮挤掉，导致非 cjx8 源永远跑不到。
LOCK=/var/lock/xianbaoju-worker-main.lock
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
# token 走 header 文件：写在 -H "x-worker-token: $TOKEN" 里会出现在 ps 的 argv，
# 同机任何用户都能读 /proc/<pid>/cmdline。
HDR=$(mktemp)
chmod 600 "$HDR"
printf 'x-worker-token: %s\n' "$TOKEN" > "$HDR"
curl -fsS --max-time 310 -X POST \
  -H @"$HDR" \
  -H "content-type: application/json" \
  -d '{}' \
  "http://127.0.0.1:3000/api/worker/run" || true
rm -f "$HDR"
echo
