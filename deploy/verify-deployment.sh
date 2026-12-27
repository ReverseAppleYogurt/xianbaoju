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

# 2026-11-16 扫描 M3：生产目录没有 .git（tar + 增量上传），git ls-files 失败输出空，
# 原来的 ! ... | grep -q . 恒为 PASS，等于这道门禁从不生效。改用 find 扫实际文件，
# 不依赖 git 元数据；同时排除 node_modules 与备份/证据目录里的模板。
#
# 2026-11-23 采纳 ci-suggestions #29（推荐 1+3）：原规则只排除 *.example，把两个生产必需
# 文件也判成泄漏——$APP_DIR/.env.local（compose `env_file` 读取、secrets 校验也依赖它）与
# $APP_DIR/deploy/.env.production（部署模板，下方 `secrets rotated` 项还要检查它）。现在改为
# 「精确白名单」：只放过这两个确定路径，其余任何 .env* 仍一律 FAIL，避免白名单放宽后漏报真泄漏。
# 负向自检：`bash deploy/verify-deployment.sh --self-test` 会造一个 .env.leak 断言必须被抓到。
# 注意：白名单随 APP_DIR 动态计算，自检改 APP_DIR 后必须重算，否则会指向真实路径。
env_leaks() {
  find "$APP_DIR" \
    -path "$APP_DIR/node_modules" -prune -o \
    -path "$APP_DIR/.git" -prune -o \
    -path "$APP_DIR/.deploy-backup" -prune -o \
    -path "$APP_DIR/artifacts" -prune -o \
    -type f -name '.env*' ! -name '*.example' \
    ! -path "$APP_DIR/.env.local" ! -path "$APP_DIR/deploy/.env.production" -print
}

if [ "${1:-}" = "--self-test" ]; then
  tmp=$(mktemp -d)
  mkdir -p "$tmp/deploy"
  : > "$tmp/.env.local"             # 必需，必须放过
  : > "$tmp/deploy/.env.production" # 必需，必须放过
  : > "$tmp/.env.example"           # 模板，必须放过
  : > "$tmp/.env.leak"              # 真实泄漏，必须被抓到
  APP_DIR="$tmp"
  hits=$(env_leaks)
  rm -rf "$tmp"
  if printf '%s\n' "$hits" | grep -q '/\.env\.leak$' &&
     ! printf '%s\n' "$hits" | grep -Eq '/\.env\.local$|/deploy/\.env\.production$|/\.env\.example$'; then
    echo "PASS  env-leak gate self-test (allowlist 放过必需文件，.env.leak 被抓)"
    exit 0
  fi
  echo "FAIL  env-leak gate self-test: hits=$hits"
  exit 1
fi

check "docker available" 'command -v docker'
check "web service running" "cd '$APP_DIR' && docker compose ps --status running | grep -q web"
check "backup sidecar uid 999" "cd '$APP_DIR' && docker compose exec -T backup id -u | grep -qx 999"
check "data dir 700/999" "[ \"\$(stat -c '%a %u' '$APP_DIR/data')\" = '700 999' ]"
check "backups dir 700/999" "[ \"\$(stat -c '%a %u' '$APP_DIR/backups')\" = '700 999' ]"
check "backup files not world/group readable" "! find '$APP_DIR/backups' -name 'zhxb-*.db*' -perm /077 -print -quit | grep -q ."
check "nginx config valid" 'nginx -t'
check "cron installed" '[ -f /etc/cron.d/xianbaoju ]'
check "worker cron log 0600" '[ "$(stat -c %a /var/log/xianbaoju-worker.log 2>/dev/null)" = 600 ]'
check "health cron log 0600" '[ "$(stat -c %a /var/log/xianbaoju-health.log 2>/dev/null)" = 600 ]'
# .env 门禁函数 env_leaks 与其负向自检已在文件开头定义（见上方 #29 说明）
check "no unexpected .env files in app tree" '[ -z "$(env_leaks)" ]'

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

# 2026-11-13 用户授权后落地：deploy/egress-guard.sh 的 check 会同时验证
# metadata /32、RFC1918 三段与「内网 apt 镜像源仍可解析」，避免为封禁把构建源一起掐掉。
bash "$APP_DIR/deploy/egress-guard.sh" check || fail=1
todo "deploy/.env.production secrets rotated" "cd '$APP_DIR' && ! grep -qE '^(ADMIN_PASSWORD|ADMIN_SECRET|WORKER_TOKEN)=please-change-me' deploy/.env.production 2>/dev/null"

echo "---"
if [ "$fail" -ne 0 ]; then echo "RESULT: FAIL (fix FAIL lines, then re-run)"; exit 1; fi
echo "RESULT: PASS (TODO lines are pending real-machine items)"
