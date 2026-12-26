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
# 锁文件打不开（目录不存在/权限错）必须显式失败，不能混同于「上一轮还在跑」——
# 后者是正常跳过 exit 0，前者是配置故障，静默等于采集长期停摆（2026-11-16 扫描 H6）。
if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建采集锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "$(date -Is) 上一轮采集仍在进行，跳过本轮"
  exit 0
fi

TOKEN="$(awk '{ sub(/\r$/, "") } /^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE")"

if [ -z "$TOKEN" ]; then
  echo "$(date -Is) 缺少 WORKER_TOKEN，跳过采集"
  exit 1
fi

echo "$(date -Is) 触发采集"
# token 走 header 文件：写在 -H "x-worker-token: $TOKEN" 里会出现在 ps 的 argv，
# 同机任何用户都能读 /proc/<pid>/cmdline。
HDR=$(mktemp)
# 任何退出路径（curl 失败/信号/chmod 异常）都清 token 临时文件，不泄漏凭据
trap 'rm -f "$HDR"' EXIT
chmod 600 "$HDR"
printf 'x-worker-token: %s\n' "$TOKEN" > "$HDR"
# 不再 || true 吞失败：curl 非 0（网络/401/超时）必须让 cron 退出非 0 并留日志，
# 否则采集主线静默停摆而 health 仍 ok（2026-11-16 扫描 H6）。
# 走 nginx 前门（80）而不是直连某个后端端口：蓝绿切流后 active 会在 3000/3001 之间切换，
# 旧容器会被 stop+rm；直连 127.0.0.1:3000 会在第一次切到 green 后永久打不到活端口，
# 采集静默停摆而 self-heal 探测 active 端口仍健康不会修（2026-11-17 扫描 C1）。
# nginx 的 location /api/worker/ 已为采集调大 read_timeout 310s 并单独限流。
if ! curl -fsS --max-time 310 -X POST \
  -H @"$HDR" \
  -H "content-type: application/json" \
  -d '{}' \
  "http://127.0.0.1/api/worker/run"; then
  rm -f "$HDR"
  echo "$(date -Is) 采集请求失败（见上方 curl 错误）" >&2
  exit 1
fi
rm -f "$HDR"
echo
