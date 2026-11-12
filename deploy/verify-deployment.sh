#!/usr/bin/env bash
# Post-deploy acceptance for xianbaoju. Read-only checks, no config changes.
# Usage: DOMAIN=example.com APP_DIR=/opt/xianbaoju bash deploy/verify-deployment.sh
# - PASS/FAIL lines: mandatory gates; any FAIL exits 1.
# - TODO lines: items still pending real-machine work (docs/ci-suggestions.md #16).
set -u
DOMAIN="${DOMAIN:-}"
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
fail=0
check() {
  if eval "$2" >/dev/null 2>&1; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi
}
todo() {
  if eval "$2" >/dev/null 2>&1; then echo "PASS  $1"; else echo "TODO  $1 (see #16)"; fi
}

check "docker available" 'command -v docker'
check "web service running" "cd '$APP_DIR' && docker compose ps --status running | grep -q web"
check "backup sidecar uid 999" "cd '$APP_DIR' && docker compose exec -T backup id -u | grep -qx 999"
check "data dir 700/999" "[ \"\$(stat -c '%a %u' '$APP_DIR/data')\" = '700 999' ]"
check "backups dir 700/999" "[ \"\$(stat -c '%a %u' '$APP_DIR/backups')\" = '700 999' ]"
check "backup files not world/group readable" "! find '$APP_DIR/backups' -name 'zhxb-*.db' -perm /077 -print -quit | grep -q ."
check "nginx config valid" 'nginx -t'
check "cron installed" '[ -f /etc/cron.d/xianbaoju ]'
check "worker cron log 0600" '[ "$(stat -c %a /var/log/xianbaoju-worker.log 2>/dev/null)" = 600 ]'
check "health cron log 0600" '[ "$(stat -c %a /var/log/xianbaoju-health.log 2>/dev/null)" = 600 ]'
check "no tracked non-example .env files" "cd '$APP_DIR' && ! git ls-files | grep -E '(^|/)\.env' | grep -v '\.example$' | grep -q ."

# 2026-11-11 线上故障回归：首页能开，但点任意站内链接整页崩到 error boundary。
# 两个直接可观测指标，任何一条不满足都说明「站点看起来活着、实际不可用」：
#   1. CSP 里不能出现 require-trusted-types-for（Next 16/Turbopack 的 chunk 加载器不兼容）
#   2. 页面路由的 RSC prefetch 不能被限流（App Router 首屏并发几十个 ?_rsc=）
# 默认打本机 nginx（127.0.0.1:80），避免域名被备案拦截时误判；可用 PROBE_BASE 覆盖。
PROBE_BASE="${PROBE_BASE:-http://127.0.0.1}"
check "csp has no require-trusted-types-for" "! curl -sSI --max-time 8 '$PROBE_BASE/' | grep -qi 'require-trusted-types-for'"

rsc_429=0
for i in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$PROBE_BASE/?_rsc=deploy-probe$i" 2>/dev/null)
  [ "$code" = "429" ] && rsc_429=$((rsc_429 + 1))
done
if [ "$rsc_429" -eq 0 ]; then
  echo "PASS  page RSC prefetch not rate-limited (40 reqs, 0 x 429)"
else
  echo "FAIL  page RSC prefetch rate-limited ($rsc_429/40 x 429) -> 用户点击导航会渲染失败"
  fail=1
fi

if [ -n "$DOMAIN" ]; then
  check "http redirects to https" "curl -sSI --max-time 8 'http://$DOMAIN' | grep -qi '^location: https://'"
  check "https sends HSTS" "curl -sSI --max-time 8 'https://$DOMAIN' | grep -qi 'strict-transport-security'"
  check "https serves site" "curl -sS --max-time 8 -o /dev/null -w '%{http_code}' 'https://$DOMAIN' | grep -q '^200$'"
  todo "nginx error pages carry nosniff/XFO" "grep -rq 'add_header X-Content-Type-Options' /etc/nginx/sites-enabled/"
  todo "SSE keeps X-Accel-Buffering: no" "curl -sS -D - -o /dev/null --max-time 8 'https://$DOMAIN/api/feed/stream' | grep -qi 'x-accel-buffering: no'"
fi

todo "egress blocks 169.254.169.254" "iptables -S OUTPUT 2>/dev/null | grep -q '169.254.169.254'"
todo "egress blocks RFC1918" "iptables -S OUTPUT 2>/dev/null | grep -Eq '10\.0\.0\.0|172\.16\.0\.0|192\.168\.0\.0'"
todo "deploy/.env.production secrets rotated" "cd '$APP_DIR' && ! grep -qE '^(ADMIN_PASSWORD|ADMIN_SECRET|WORKER_TOKEN)=please-change-me' deploy/.env.production 2>/dev/null"

echo "---"
if [ "$fail" -ne 0 ]; then echo "RESULT: FAIL (fix FAIL lines, then re-run)"; exit 1; fi
echo "RESULT: PASS (TODO lines are pending real-machine items)"
