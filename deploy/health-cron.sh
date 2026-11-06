#!/usr/bin/env bash
# 每分钟由 /etc/cron.d/xianbaoju 调用（免费的系统 cron）。
#
# 只看 /api/health 的 ok 是不够的：README 实测过 590 分钟零产出而 health 一直是 ok，
# 唯一能发现采集停摆的信号是带 token 返回的 stalledSources。
# 连续 2 次异常才告警，避免抖动刷屏；恢复时发一条通知。
# 告警通道用 ntfy.sh 公开 topic（免费、无需注册），留空则只写 cron 日志。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"
STATE="/var/tmp/xianbaoju-health-fails"
STAMP="$(date -Is)"

TOKEN="$(awk '/^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE")"
TOPIC="$(awk '/^NTFY_TOPIC=/{sub(/^NTFY_TOPIC=/, ""); print; exit}' "$ENV_FILE")"

notify() {
  local msg="$1"
  if [ -z "$TOPIC" ]; then
    echo "$STAMP [告警·未推送] $msg"
    return
  fi
  curl -fsS --max-time 10 \
    -H "Title: 线报局" \
    -H "Priority: high" \
    --data-binary "$msg" \
    "https://ntfy.sh/$TOPIC" >/dev/null 2>&1 || echo "$STAMP ntfy 推送失败"
}

prev="$(cat "$STATE" 2>/dev/null || echo 0)"
case "$prev" in
  ''|*[!0-9]*) prev=0 ;;
esac

body="$(curl -fsS --max-time 15 -H "x-worker-token: $TOKEN" \
  "http://127.0.0.1:3000/api/health" 2>/dev/null || true)"

problem=""
if [ -z "$body" ]; then
  problem="站点不可达"
else
  problem="$(printf '%s' "$body" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("health 响应不是 JSON")
    sys.exit(0)
msgs = []
if not d.get("ok") or d.get("status") != "ok":
    msgs.append("health=" + str(d.get("status")))
s = d.get("stalledSources") or []
if s:
    msgs.append("采集停滞 " + str(len(s)) + " 个源：" + ", ".join(str(x.get("name")) for x in s[:3]))
print("; ".join(msgs))
' 2>/dev/null || true)"
fi

if [ -n "$problem" ]; then
  fails=$((prev + 1))
  echo "$fails" > "$STATE"
  echo "$STAMP 异常（第 ${fails} 次）：$problem"
  if [ "$fails" -eq 2 ]; then
    notify "线报局异常：$problem"
  fi
else
  echo 0 > "$STATE"
  if [ "$prev" -ge 2 ]; then
    notify "线报局已恢复"
  fi
  echo "$STAMP ok"
fi
