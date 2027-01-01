#!/usr/bin/env bash
# Post-deploy acceptance for xianbaoju. Read-only checks, no config changes.
# Usage: DOMAIN=example.com APP_DIR=/opt/xianbaoju bash deploy/verify-deployment.sh
# - PASS/FAIL lines: mandatory gates; any FAIL exits 1.
# - TODO lines: items still pending real-machine work (docs/ci-suggestions.md #16).
set -u
DOMAIN="${DOMAIN:-}"
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
fail=0
CHECK_DIAG=""
check() {
  # 用法: check <label> <cmd...>。命令以 "$@" 直接执行，不做字符串拼接求值，
  # 避免环境变量拼进检查串形成命令注入。可选诊断后缀经 CHECK_DIAG 传入（仅失败时输出）。
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then echo "PASS  $label"; else echo "FAIL  $label${CHECK_DIAG:+ $CHECK_DIAG}"; fail=1; fi
  CHECK_DIAG=""
}
todo() {
  # 用法: todo <label> <cmd...>，命令以 "$@" 直接执行。
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then echo "PASS  $label"; else echo "TODO  $label (see #16)"; fi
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
#
# 2026-12-31 采纳 ci-suggestions #64 收窄白名单：原实现整目录 `-path "$APP_DIR/.deploy-backup" -prune`，
# 备份目录内任何 .env 变体都被放过。现改为只对 `$APP_DIR/.deploy-backup/<目录>/...` 下
# （深度 ≥1 目录）且文件名匹配 `.env.local.bak-*` 的备份放行；.deploy-backup 根目录、
# 其它 .env 变体、仓库根与 /app 树一律 fail-closed（根目录散落备份给出修复指引见
# scripts/check-prod-config.mjs）。
env_leaks() {
  {
    find "$APP_DIR" \
      -path "$APP_DIR/node_modules" -prune -o \
      -path "$APP_DIR/.git" -prune -o \
      -path "$APP_DIR/artifacts" -prune -o \
      -type f -name '.env*' ! -name '*.example' \
      ! -path "$APP_DIR/.env.local" ! -path "$APP_DIR/deploy/.env.production" \
      ! -path "$APP_DIR/.deploy-backup/*" -print
    if [ -d "$APP_DIR/.deploy-backup" ]; then
      find "$APP_DIR/.deploy-backup" -type f -name '.env*' -print | while IFS= read -r p; do
        rel="${p#"$APP_DIR/.deploy-backup/"}"
        case "$rel" in
          */*)
            case "${p##*/}" in
              .env.local.bak-*) ;; # 合规备份：深度 ≥1 目录 + 文件名精确匹配
              *) printf '%s\n' "$p" ;;
            esac
            ;;
          *) printf '%s\n' "$p" ;; # .deploy-backup 根目录直接放 .env*：不放过
        esac
      done
    fi
  }
}

# 2026-12-28 采纳 ci-suggestions #53 诊断增强：只输出命中文件的 basename（逗号分隔），
# 不输出完整路径或文件内容，避免把密钥写进 CD 日志；白名单与 fail=1 门禁语义不变。
env_leak_basenames() {
  local p names=""
  while IFS= read -r p || [ -n "$p" ]; do
    [ -n "$p" ] || continue
    if [ -n "$names" ]; then names="$names,${p##*/}"; else names="${p##*/}"; fi
  done
  printf '%s' "$names"
}
env_leak_diag() {
  printf 'hits=%s' "$(env_leaks | env_leak_basenames)"
}
# .env 门禁的命令封装：env_leaks 是本脚本内的 shell 函数，包一层供 check 以 "$@" 方式调用。
no_env_leaks() {
  [ -z "$(env_leaks)" ]
}

if [ "${1:-}" = "--self-test" ]; then
  script_path="${BASH_SOURCE[0]}"
  # 直接从脚本源码取真实门禁行；自检不再对该行做字符串求值，改为两段验证：
  # (1) 源码断言：门禁行必须把诊断接在 env_leak_diag 上（删掉接线会让本自检必然失败）；
  # (2) 用真实 check 函数（APP_DIR 指向自检临时目录）复现同一门禁，取真实 FAIL 输出。
  gate_line=$(grep -E '^CHECK_DIAG=.*check "no unexpected \.env files in app tree"' "$script_path" | head -n 1)
  gate_diag_arg=""
  case "$gate_line" in *env_leak_diag*) gate_diag_arg=env_leak_diag ;; esac
  tmp=$(mktemp -d)
  mkdir -p "$tmp/deploy" "$tmp/.deploy-backup/env-backups"
  : > "$tmp/.env.local"             # 必需，必须放过
  : > "$tmp/deploy/.env.production" # 必需，必须放过
  : > "$tmp/.env.example"           # 模板，必须放过
  : > "$tmp/.deploy-backup/env-backups/.env.local.bak-20270101T000000Z" # #64 合规备份，必须放过
  APP_DIR="$tmp"
  # #64 双例之一：只有合规 bak 备份时整门禁必须 PASS（hits 为空）
  bak_hits=$(env_leaks)
  bak_fail_status=$(fail=0; CHECK_DIAG="" check "no unexpected .env files in app tree" no_env_leaks >/dev/null 2>&1; printf '%s' "$fail")
  printf 'SELFTEST_DO_NOT_LEAK=1\n' > "$tmp/.env.leak" # 真实泄漏，必须被抓到且内容不得外泄
  # #64 双例之二：.deploy-backup 内其它 .env 变体与深度 0 的备份必须 FAIL
  : > "$tmp/.deploy-backup/env-backups/.env.production.bak-20270101T000000Z"
  : > "$tmp/.deploy-backup/.env.local.bak-depth0"
  hits=$(env_leaks)
  # 在自检临时目录中用真实 check 复现门禁，取真实 FAIL 输出（含诊断后缀）
  gate_out=$(CHECK_DIAG="$(env_leak_diag)" check "no unexpected .env files in app tree" no_env_leaks)
  gate_fail_status=$(fail=0; CHECK_DIAG="$(env_leak_diag)" check "no unexpected .env files in app tree" no_env_leaks >/dev/null 2>&1; printf '%s' "$fail")
  rm -rf "$tmp"
  diag_ok=0
  case "$gate_diag_arg" in *env_leak_diag*) diag_ok=1 ;; esac
  if [ -z "$bak_hits" ] && [ "$bak_fail_status" = 0 ] &&
     [ "$diag_ok" = 1 ] &&
     printf '%s\n' "$hits" | grep -q '/\.env\.leak$' &&
     printf '%s\n' "$hits" | grep -q '/\.env\.production\.bak-20270101T000000Z$' &&
     printf '%s\n' "$hits" | grep -q '/\.deploy-backup/\.env\.local\.bak-depth0$' &&
     ! printf '%s\n' "$hits" | grep -q '\.env\.local\.bak-20270101T000000Z' &&
     ! printf '%s\n' "$hits" | grep -Eq '/\.env\.local$|/deploy/\.env\.production$|/\.env\.example$' &&
     printf '%s\n' "$gate_out" | grep -q '^FAIL  no unexpected \.env files in app tree hits=' &&
     printf '%s\n' "$gate_out" | grep -q 'hits=.*\.env\.leak' &&
     printf '%s\n' "$gate_out" | grep -q '\.env\.production\.bak-20270101T000000Z' &&
     printf '%s\n' "$gate_out" | grep -q '\.env\.local\.bak-depth0' &&
     ! printf '%s\n' "$gate_out" | grep -q "$tmp" &&
     ! printf '%s\n' "$gate_out" | grep -q 'SELFTEST_DO_NOT_LEAK' &&
     [ "$gate_fail_status" = 1 ]; then
    echo "PASS  env-leak gate self-test (allowlist 放过必需文件与 .deploy-backup/<dir>/.env.local.bak-*，真实门禁行接 env_leak_diag、抓到 .env.leak 与非 bak 变体且诊断行只含 basename)"
    exit 0
  fi
  echo "FAIL  env-leak gate self-test: gate_line=$gate_line gate_diag_arg=$gate_diag_arg bak_hits=$bak_hits bak_fail_status=$bak_fail_status gate_fail_status=$gate_fail_status"
  exit 1
fi

check "docker available" bash -c 'command -v docker'
check "web service running" bash -c "cd '$APP_DIR' && docker compose ps --status running | grep -q web"
check "backup sidecar uid 999" bash -c "cd '$APP_DIR' && docker compose exec -T backup id -u | grep -qx 999"
check "data dir 700/999" bash -c "[ \"\$(stat -c '%a %u' '$APP_DIR/data')\" = '700 999' ]"
check "backups dir 700/999" bash -c "[ \"\$(stat -c '%a %u' '$APP_DIR/backups')\" = '700 999' ]"
check "backup files not world/group readable" bash -c "! find '$APP_DIR/backups' -name 'zhxb-*.db*' -perm /077 -print -quit | grep -q ."
check "nginx config valid" bash -c 'nginx -t'
check "cron installed" bash -c '[ -f /etc/cron.d/xianbaoju ]'
check "worker cron log 0600" bash -c '[ "$(stat -c %a /var/log/xianbaoju-worker.log 2>/dev/null)" = 600 ]'
check "health cron log 0600" bash -c '[ "$(stat -c %a /var/log/xianbaoju-health.log 2>/dev/null)" = 600 ]'
# .env 门禁函数 env_leaks 与其负向自检已在文件开头定义（见上方 #29 说明）
CHECK_DIAG="$(env_leak_diag)" check "no unexpected .env files in app tree" no_env_leaks

# 2026-11-11 线上故障回归：首页能开，但点任意站内链接整页崩到 error boundary。
# 两个直接可观测指标，任何一条不满足都说明「站点看起来活着、实际不可用」：
#   1. CSP 里不能出现 require-trusted-types-for（Next 16/Turbopack 的 chunk 加载器不兼容）
#   2. 页面路由的 RSC prefetch 不能被限流（App Router 首屏并发几十个 ?_rsc=）
# 默认打本机 nginx（127.0.0.1:80），避免域名被备案拦截时误判；可用 PROBE_BASE 覆盖。
PROBE_BASE="${PROBE_BASE:-http://127.0.0.1}"
# 2026-12-31 安全扫描 P2：DOMAIN/PROBE_BASE 来自环境变量且会被拼进检查命令，
# 先做白名单校验排除 shell 元字符；默认值（127.0.0.1）必须仍然通过。
if [ -n "$DOMAIN" ] && ! printf '%s' "$DOMAIN" | grep -qE '^[A-Za-z0-9.-]+$'; then
  echo 'FAIL  invalid DOMAIN, must match ^[A-Za-z0-9.-]+$'; exit 1
fi
if ! printf '%s' "$PROBE_BASE" | grep -qE '^https?://[]A-Za-z0-9.:[-]+$'; then
  echo 'FAIL  invalid PROBE_BASE, must match ^https?://[A-Za-z0-9.:\[\]-]+$'; exit 1
fi
check "csp has no require-trusted-types-for" bash -c "! curl -sSI --max-time 8 '$PROBE_BASE/' | grep -qi 'require-trusted-types-for'"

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
  check "http redirects to https" bash -c "curl -sSI --max-time 8 'http://$DOMAIN' | grep -qi '^location: https://'"
  check "https sends HSTS" bash -c "curl -sSI --max-time 8 'https://$DOMAIN' | grep -qi 'strict-transport-security'"
  check "https serves site" bash -c "curl -sS --max-time 8 -o /dev/null -w '%{http_code}' 'https://$DOMAIN' | grep -q '^200$'"
  todo "nginx error pages carry nosniff/XFO" bash -c "grep -rq 'add_header X-Content-Type-Options' /etc/nginx/sites-enabled/"
  todo "SSE keeps X-Accel-Buffering: no" bash -c "curl -sS -D - -o /dev/null --max-time 8 'https://$DOMAIN/api/feed/stream' | grep -qi 'x-accel-buffering: no'"
fi

# 2026-11-13 用户授权后落地：deploy/egress-guard.sh 的 check 会同时验证
# metadata /32、RFC1918 三段与「内网 apt 镜像源仍可解析」，避免为封禁把构建源一起掐掉。
bash "$APP_DIR/deploy/egress-guard.sh" check || fail=1
todo "deploy/.env.production secrets rotated" bash -c "cd '$APP_DIR' && ! grep -qE '^(ADMIN_PASSWORD|ADMIN_SECRET|WORKER_TOKEN)=please-change-me' deploy/.env.production 2>/dev/null"

echo "---"
if [ "$fail" -ne 0 ]; then echo "RESULT: FAIL (fix FAIL lines, then re-run)"; exit 1; fi
echo "RESULT: PASS (TODO lines are pending real-machine items)"
