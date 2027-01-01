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
# 状态放 root-owned /var/lib/xianbaoju（755），避免世界可写固定路径被低权用户预置符号链接劫持
STATE="/var/lib/xianbaoju/health-fails"
STAMP="$(date -Is)"

TOKEN="$(awk '{ sub(/\r$/, "") } /^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE")"
TOPIC="$(awk '{ sub(/\r$/, "") } /^NTFY_TOPIC=/{sub(/^NTFY_TOPIC=/, ""); print; exit}' "$ENV_FILE")"

# 没有 token 时 /api/health 走匿名分支，永远不返回 stalledSources，
# 监控会「一直 ok」——这比报错更危险，直接失败让 cron 日志可见。
if [ -z "$TOKEN" ]; then
  echo "$STAMP 缺少 WORKER_TOKEN，无法获取 stalledSources"
  exit 1
fi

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

# token 走 header 文件，避免出现在 ps 的 argv 里
HDR=$(mktemp)
# 任何退出路径（curl 失败/信号/chmod 异常）都清 token 临时文件，不泄漏凭据
trap 'rm -f "$HDR"' EXIT
chmod 600 "$HDR"
printf 'x-worker-token: %s\n' "$TOKEN" > "$HDR"
# 走 nginx 前门（80）：蓝绿切到 green(3001) 后旧 3000 容器被销毁，直连会恒报"站点不可达"（2026-11-17 扫描 C1）
body="$(curl -fsS --max-time 15 -H @"$HDR" \
  "http://127.0.0.1/api/health" 2>/dev/null || true)"
rm -f "$HDR"

problem=""
if [ -z "$body" ]; then
  problem="站点不可达"
elif ! command -v python3 >/dev/null 2>&1; then
  # fail-closed：解析器缺失时命令替换只会得到空串，不能让它「空 problem = 健康」清零失败计数
  problem="health 解析失败（未找到 python3）"
else
  parse_status=0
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
# counts 是带 token 分支独有的字段；缺失说明 token 没生效，stalledSources 不可信
if "counts" not in d:
    msgs.append("token 未生效（响应无 counts）")
s = d.get("stalledSources") or []
if s:
    msgs.append("采集停滞 " + str(len(s)) + " 个源：" + ", ".join(str(x.get("name")) for x in s[:3]))
print("; ".join(msgs))
' 2>/dev/null)" || parse_status=$?
  # python3 崩溃/被杀时退出码非 0（stdout 可能为空或半截）：必须覆盖成解析失败，走告警分支
  if [ "$parse_status" -ne 0 ]; then
    problem="health 解析失败（python3 退出码 ${parse_status}）"
  fi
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
