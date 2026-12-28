#!/usr/bin/env bash
# 每 1 分钟由 /etc/cron.d/xianbaoju 调用：只跑 cjx8 官方 OpenAPI 源（唯一允许的请求方式），
# 让分钟级更新的内容尽快入库；其余源仍由 5 分钟的 worker-cron.sh 负责。
# 与主通道用不同的锁：源集合不重叠（主通道排除 openapi），共用一把锁会让
# 每分钟的快轮把 5 分钟主轮挤掉。SQLite 并发写由 busy_timeout 兜底。
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
ENV_FILE="$APP_DIR/.env.local"

LOCK=/var/lock/xianbaoju-worker-cjx8.lock
# 锁创建失败是配置故障，显式失败；flock busy 才是正常跳过（2026-11-16 扫描 H6）
if ! exec 9>"$LOCK"; then
  echo "$(date -Is) 无法创建 cjx8 采集锁文件 $LOCK，本轮中止" >&2
  exit 1
fi
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  exit 0
fi

# .env.local 可能带 CRLF（Windows 手工编辑），取值后统一 tr -d '\r' 去回车（与 activities-prune-cron.sh 同口径）。
TOKEN="$(awk '/^WORKER_TOKEN=/{sub(/^WORKER_TOKEN=/, ""); print; exit}' "$ENV_FILE" | tr -d '\r')"
if [ -z "$TOKEN" ]; then
  echo "$(date -Is) 缺少 WORKER_TOKEN，跳过 cjx8 快采"
  exit 1
fi

echo "$(date -Is) 触发 cjx8 openapi 快采"
# 超时必须大于服务端一轮的耗时：55s 先于服务端完成会让 flock 提前释放，
# 下一分钟照常发起新一轮，尾部源在 tryLock busy 时被静默跳过（不写 source_runs）。
# token 走 header 文件，避免出现在 ps 的 argv 里被同机其他用户看到。
HDR=$(mktemp)
# 任何退出路径都清 token 临时文件（2026-11-16 二轮评审）
trap 'rm -f "$HDR"' EXIT
chmod 600 "$HDR"
printf 'x-worker-token: %s\n' "$TOKEN" > "$HDR"
# 不再 || true 吞失败（2026-11-16 扫描 H6）
# 走 nginx 前门（80）：蓝绿切到 green(3001) 后旧 3000 容器被销毁，直连会永久停摆（2026-11-17 扫描 C1）
if ! curl -fsS --max-time 120 -X POST \
  -H @"$HDR" \
  -H "content-type: application/json" \
  -d '{"onlyOpenapi":true}' \
  "http://127.0.0.1/api/worker/run"; then
  rm -f "$HDR"
  echo "$(date -Is) cjx8 快采请求失败（见上方 curl 错误）" >&2
  exit 1
fi
rm -f "$HDR"
echo
