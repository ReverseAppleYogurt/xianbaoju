#!/usr/bin/env bash
# CD 锚点同步：由 root-owned 固定脚本执行，避免 cd.yml 通过 sudo bash -s
# 把任意 stdin 当 root 执行（CD 密钥降权，2026-12-07）。
# 调用：sudo -n /srv/xianbaoju/deploy/anchor-sync.sh <40 位 SHA>
set -euo pipefail

SHA="${1:-}"
if ! printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$'; then
  echo "anchor-sync: SHA must be 40 lowercase hex, got '$SHA'" >&2
  exit 2
fi

anchor=/srv/xianbaoju/.deploy-anchor
if [ -f "$anchor" ]; then
  cp -p "$anchor" "$anchor.bak-cd-$SHA-$(date -u +%Y%m%dT%H%M%SZ)"
fi
{
  echo "HEAD=$SHA TAG=none DEPLOYED_AT_UTC=$(date -u +%FT%TZ) SOURCE=cd-$SHA"
} > "$anchor"
chmod 644 "$anchor"
echo "ANCHOR_SYNC_OK sha=$SHA"
