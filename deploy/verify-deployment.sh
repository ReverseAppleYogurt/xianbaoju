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

# 2027-01-02 线上事故护栏（07:00 三平台 TOP1 日报连续两天 Cannot find module）：
# 生产 CD 的 compose 读 root-owned /etc/xianbaoju/docker-compose.yml，其中 dockerfile 指向
# /etc/xianbaoju/Dockerfile（trusted 副本）；副本漂移缺 `COPY --from=builder /app/deploy/official-top-digest/
# ./official-top-digest/` 时镜像构建/部署全绿，直到 cron 在容器内 exec 才 MODULE_NOT_FOUND。
# 两道部署期门禁（见下方主检查区）：
#   1) trusted Dockerfile 必须与 app Dockerfile 逐字节一致（改 Dockerfile 必须同步 /etc 副本）；
#   2) deploy/*-cron.sh 里「容器内 node 执行的子目录 .mjs 目标」必须已存在于 active 容器 /app 下。
# 例外：同一脚本内已被 `docker cp ...:/app/<target>` 拷进容器的目标（prune-noimage-posts.mjs、
# score-post-validity.mjs）不依赖镜像提供，排除；无目录段的目标（直接放 /app 根）同样只可能靠 docker cp。

# 输出「容器内 node cron」脚本去掉整行注释后的正文；非此类脚本输出空。
cron_node_body() {
  local f="$1" body
  [ -f "$f" ] || return 0
  body=$(grep -v '^[[:space:]]*#' "$f" 2>/dev/null || true)
  printf '%s\n' "$body" | grep -qE '(^|[^[:alnum:]_])docker[[:space:]]+exec([^[:alnum:]_]|$)' || return 0
  printf '%s\n' "$body" | grep -qE '(^|[^[:alnum:]_])node([^[:alnum:]_]|$)' || return 0
  printf '%s\n' "$body"
}

# 一个 cron 脚本里容器内 node 目标（原始：未去重、未排除 docker cp）
cron_file_node_targets() {
  local f="$1" body
  body=$(cron_node_body "$f")
  [ -n "$body" ] || return 0
  printf '%s\n' "$body" \
    | grep -oE '\bnode[[:space:]]+(--[A-Za-z0-9-]+[[:space:]]+)*[A-Za-z0-9._/-]+\.mjs' \
    | sed -E 's/^node[[:space:]]+//; s/^(--[A-Za-z0-9-]+[[:space:]]+)+//; s#^(\./)+##' || true
}

# 一个 cron 脚本里已 docker cp 进容器 /app 的 .mjs 目标
cron_file_cp_targets() {
  local f="$1" body
  body=$(cron_node_body "$f")
  [ -n "$body" ] || return 0
  printf '%s\n' "$body" | grep -oE ':/app/[A-Za-z0-9._/-]+\.mjs' | sed 's#^:/app/##' || true
}

# 全部 deploy/*-cron.sh 汇总的「必须由镜像提供」的容器内目标：排除 docker cp 目标与无目录段目标，
# 去重保序。读取 $APP_DIR/deploy。
cron_targets() {
  local f t cp
  for f in "$APP_DIR"/deploy/*-cron.sh; do
    [ -f "$f" ] || continue
    cp=$(cron_file_cp_targets "$f")
    for t in $(cron_file_node_targets "$f"); do
      case "$t" in
        */*) ;;
        *) continue ;; # /app 根目录脚本只可能靠 docker cp，不要求镜像自带
      esac
      if [ -n "$cp" ] && printf '%s\n' "$cp" | grep -qxF "$t"; then continue; fi
      printf '%s\n' "$t"
    done
  done | awk '!seen[$0]++'
}

# fail-closed：存在容器内 node cron 却解析出 0 个目标 → 输出该文件名（解析规则被改坏？）
cron_parse_broken() {
  local f
  for f in "$APP_DIR"/deploy/*-cron.sh; do
    [ -f "$f" ] || continue
    if [ -n "$(cron_node_body "$f")" ] && [ -z "$(cron_file_node_targets "$f")" ]; then
      printf '%s\n' "${f##*/}"
    fi
  done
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
  else
    echo "FAIL  env-leak gate self-test: gate_line=$gate_line gate_diag_arg=$gate_diag_arg bak_hits=$bak_hits bak_fail_status=$bak_fail_status gate_fail_status=$gate_fail_status"
    exit 1
  fi

  # 2027-01-02 新增门禁自检：cron 目标解析（含 docker cp 排除）、fail-closed、trusted Dockerfile parity。
  st=$(mktemp -d)
  mkdir -p "$st/deploy" "$st/etc"
  printf '%s\n' '#!/usr/bin/env bash' \
    'docker exec -w /app ciyng node --experimental-strip-types ./a-dir/send.mjs "$@"' \
    > "$st/deploy/a-cron.sh"
  printf '%s\n' '#!/usr/bin/env bash' 'echo no node exec here' > "$st/deploy/b-cron.sh"
  printf '%s\n' '#!/usr/bin/env bash' \
    'sudo docker cp /srv/x/deploy/r.mjs "$C:/app/r.mjs"' \
    'sudo docker exec -w /app "$C" node r.mjs --apply' \
    > "$st/deploy/c-cron.sh"
  printf '%s\n' '#!/usr/bin/env bash' \
    'sudo docker cp /srv/x/scripts/s.mjs "$C:/app/cp-dir/s.mjs"' \
    'sudo docker exec -w /app "$C" node --experimental-strip-types cp-dir/s.mjs' \
    > "$st/deploy/d-cron.sh"
  mkdir -p "$st/broken/deploy"
  printf '%s\n' '#!/usr/bin/env bash' \
    'docker exec -w /app "$C" node --experimental-strip-types "${SCRIPT:-}"' \
    > "$st/broken/deploy/x-cron.sh"
  mkdir -p "$st/empty/deploy"
  printf '%s\n' '#!/usr/bin/env bash' 'echo plain cron' > "$st/empty/deploy/y-cron.sh"
  saved_app_dir="$APP_DIR"
  APP_DIR="$st"
  targets_out=$(cron_targets | tr '\n' ' ')
  broken_out=$(cron_parse_broken)
  APP_DIR="$st/broken"
  broken_bad=$(cron_parse_broken)
  bad_targets=$(cron_targets)
  APP_DIR="$st/empty"
  empty_broken=$(cron_parse_broken)
  APP_DIR="$saved_app_dir"
  # trusted Dockerfile parity：同 → cmp 0，漂移 → cmp 非 0（不依赖真实 /etc/xianbaoju）
  printf 'FROM node:22 AS runner\n' > "$st/etc/Dockerfile"
  cp "$st/etc/Dockerfile" "$st/Dockerfile"
  same_rc=0
  cmp -s "$st/etc/Dockerfile" "$st/Dockerfile" || same_rc=$?
  printf '# drift\n' >> "$st/Dockerfile"
  diff_rc=0
  cmp -s "$st/etc/Dockerfile" "$st/Dockerfile" || diff_rc=$?
  rm -rf "$st"
  # 主检查区门禁行必须在源码里真实存在（被删/被改名/加 `|| true`/改坏条件即本自检失败）。
  # 2027-01-02 第三轮加固：不再保存期望行字符串（与门禁行共享 token 时，对整文件做字符串替换
  # 如 `test -f`→`true` 会把期望值一起改掉，形成自洽假绿），改为「整行 + 换行」的 SHA-256 裸常量：
  #   ① parity 门禁行；② cron_target 循环行 → ③ 其下一行容器内 target 检查 → ④ 再下一行 done；
  #   ⑤ fail-closed 条件行 → ⑥ 其下一行 FAIL echo → ⑦ 再下一行 fail=1。
  # 2027-01-02 第四轮加固（位置锚 + 唯一性锚）：防止把正确门禁行复制到文件末尾/别处造成假绿，
  # 也防止末尾注释命中 marker 造成假红：
  #   - `anchor_marker` 只统计非注释行（行首可选空白后 # 不计），输出「最后命中行号 与 命中行数」；
  #   - 唯一性：三个 marker 的非注释命中行数都必须恰为 2（本自检的调用行 + 主门禁行各 1）；
  #   - 位置：parity 行、cron 循环末行 done、fail-closed 末行 fail=1 的行号都必须小于主结果行
  #     （最后一条 `echo "RESULT ...`）的行号；
  #   - 锚定行本身不得是 marker 调用行（不含 anchor_marker），且整行哈希必须等于对应常量。
  if ! command -v sha256sum >/dev/null 2>&1; then
    echo "FAIL  cron-target self-test: sha256sum not available, cannot verify source anchors (add Git usr/bin to PATH)"
    exit 1
  fi
  sha_parity=e8f86922764696180692444ad83fd4d2ba8596d741a0c9a18c62ef5da7d310ad
  sha_cron_for=cea6f012a4bf07d126986e528a0e455c5ec8eb0241acc70463ea3fa59d064e28
  sha_cron_check=3466ffce19ea6354f8c8db8872157a3438c305195cb5baee3ed7cfd571d121ae
  sha_cron_done=a357ed1caef51deeef0bc0c410acb3b9cb59a4c096eb62af0275062d4e3ae7e0
  sha_broken_if=74cf8ee85cc640e8a08e8baa767991149177a6bfefbd837eadf68f9a93771421
  sha_broken_echo=8fb66d84e408b782e9046a5a08f262df202772643498863b20ac45f4381aced4
  sha_broken_fail=b5e12ccbd215fa0305c67c32bf304e9cd5fed116678690ce2d374496e84e61d5
  anchor_marker() {
    # 只统计非注释行（行首可选空白后 # 的行不计）：输出「最后命中行号 命中行数」
    awk -v m="$1" 'BEGIN { n = 0; c = 0 } /^[[:space:]]*#/ { next } index($0, m) { n = NR; c++ } END { printf "%s %s\n", n, c }' "$script_path" 2>/dev/null
  }
  anchor_hash() {
    sed -n "${1}p" "$script_path" 2>/dev/null | sha256sum | awk '{print $1}'
  }
  anchor_excerpt() {
    sed -n "${1}p" "$script_path" 2>/dev/null | cut -c1-160
  }
  parity_no=""
  parity_marker_count=""
  read -r parity_no parity_marker_count <<< "$(anchor_marker 'trusted Dockerfile matches app Dockerfile')"
  parity_ok=0
  parity_obs="-"
  parity_line=""
  if [ -n "$parity_no" ]; then
    parity_obs=$(anchor_hash "$parity_no")
    parity_line=$(anchor_excerpt "$parity_no")
    if [ "$parity_obs" = "$sha_parity" ]; then parity_ok=1; fi
  fi
  cron_for_no=""
  cron_for_marker_count=""
  read -r cron_for_no cron_for_marker_count <<< "$(anchor_marker 'for cron_target in ')"
  cron_loop_ok=0
  cron_for_line=""
  cron_check_no=""
  cron_check_obs="-"
  cron_check_line=""
  cron_done_no=""
  cron_done_obs="-"
  cron_done_line=""
  cron_for_obs="-"
  if [ -n "$cron_for_no" ]; then
    cron_check_no=$((cron_for_no + 1))
    cron_done_no=$((cron_for_no + 2))
    cron_for_line=$(anchor_excerpt "$cron_for_no")
    cron_check_line=$(anchor_excerpt "$cron_check_no")
    cron_done_line=$(anchor_excerpt "$cron_done_no")
    cron_for_obs=$(anchor_hash "$cron_for_no")
    cron_check_obs=$(anchor_hash "$cron_check_no")
    cron_done_obs=$(anchor_hash "$cron_done_no")
    if [ "$cron_for_obs" = "$sha_cron_for" ] && [ "$cron_check_obs" = "$sha_cron_check" ] &&
       [ "$cron_done_obs" = "$sha_cron_done" ]; then
      cron_loop_ok=1
    fi
  fi
  broken_if_no=""
  broken_if_marker_count=""
  read -r broken_if_no broken_if_marker_count <<< "$(anchor_marker 'broken_cron" ]; then')"
  broken_ok=0
  broken_if_line=""
  broken_if_obs="-"
  broken_echo_no=""
  broken_echo_obs="-"
  broken_echo_line=""
  broken_fail_no=""
  broken_fail_obs="-"
  broken_fail_line=""
  if [ -n "$broken_if_no" ]; then
    broken_echo_no=$((broken_if_no + 1))
    broken_fail_no=$((broken_if_no + 2))
    broken_if_line=$(anchor_excerpt "$broken_if_no")
    broken_echo_line=$(anchor_excerpt "$broken_echo_no")
    broken_fail_line=$(anchor_excerpt "$broken_fail_no")
    broken_if_obs=$(anchor_hash "$broken_if_no")
    broken_echo_obs=$(anchor_hash "$broken_echo_no")
    broken_fail_obs=$(anchor_hash "$broken_fail_no")
    if [ "$broken_if_obs" = "$sha_broken_if" ] && [ "$broken_echo_obs" = "$sha_broken_echo" ] &&
       [ "$broken_fail_obs" = "$sha_broken_fail" ]; then
      broken_ok=1
    fi
  fi
  # 位置锚：最后一条主结果行（`echo "RESULT ...`）之前必须依次是真实门禁行；
  # 三个关键锚点（parity / cron 循环末行 done / fail-closed 末行 fail=1）都必须严格早于结果行，
  # 防止把正确门禁行复制到文件末尾/结果行之后冒充通过。
  result_no=$(grep -nE '^[[:space:]]*echo "RESULT' "$script_path" 2>/dev/null | tail -n 1 | cut -d: -f1)
  position_ok=0
  if [ -n "$result_no" ] && [ -n "$parity_no" ] && [ -n "$cron_done_no" ] && [ -n "$broken_fail_no" ] &&
     [ "$parity_no" -lt "$result_no" ] &&
     [ "$cron_done_no" -lt "$result_no" ] &&
     [ "$broken_fail_no" -lt "$result_no" ]; then
    position_ok=1
  fi
  # 唯一性锚：每个 marker 在非注释行中必须恰出现 2 行（本自检的 anchor_marker 调用行 + 主门禁行），
  # 多出来源（末尾/任意位置复制正确行、追加含 marker 的非注释行）即 FAIL。
  uniqueness_ok=0
  if [ "$parity_marker_count" = 2 ] && [ "$cron_for_marker_count" = 2 ] && [ "$broken_if_marker_count" = 2 ]; then
    uniqueness_ok=1
  fi
  # 锚定行本身不得是 marker 调用行（该行不含 anchor_marker）
  call_line_ok=1
  case "$parity_line|cron_for_line|cron_check_line|cron_done_line|broken_if_line|broken_echo_line|broken_fail_line" in
    *anchor_marker*) call_line_ok=0 ;;
  esac
  if [ "$targets_out" = "a-dir/send.mjs " ] &&
     [ -z "$broken_out" ] &&
     [ "$broken_bad" = "x-cron.sh" ] &&
     [ -z "$bad_targets" ] &&
     [ -z "$empty_broken" ] &&
     [ "$same_rc" = 0 ] &&
     [ "$diff_rc" != 0 ] &&
     [ "$parity_ok" = 1 ] &&
     [ "$cron_loop_ok" = 1 ] &&
     [ "$broken_ok" = 1 ] &&
     [ "$position_ok" = 1 ] &&
     [ "$uniqueness_ok" = 1 ] &&
     [ "$call_line_ok" = 1 ]; then
    echo "PASS  cron-target self-test (只解析容器内 node 子目录目标并排除 docker cp 目标：targets=[$targets_out] broken=[$broken_bad] parity_same_rc=$same_rc parity_diff_rc=$diff_rc 源码锚 7 行 SHA-256 常量比对全中，位置锚 position_ok=$position_ok(result_no=$result_no) 与唯一性锚 uniqueness_ok=$uniqueness_ok(counts=$parity_marker_count/$cron_for_marker_count/$broken_if_marker_count) 已校验)"
    exit 0
  fi
  echo "FAIL  cron-target self-test: targets_out=[$targets_out] broken_out=[$broken_out] broken_bad=[$broken_bad] bad_targets=[$bad_targets] empty_broken=[$empty_broken] same_rc=$same_rc diff_rc=$diff_rc position_ok=$position_ok uniqueness_ok=$uniqueness_ok call_line_ok=$call_line_ok result_no=$result_no parity_no=$parity_no cron_done_no=$cron_done_no broken_fail_no=$broken_fail_no marker_counts=$parity_marker_count/$cron_for_marker_count/$broken_if_marker_count"
  echo "  anchors parity: ok=$parity_ok line=$parity_no obs=$parity_obs exp=$sha_parity excerpt=[$parity_line]"
  echo "  anchors cron-loop: ok=$cron_loop_ok lines=$cron_for_no/$cron_check_no/$cron_done_no obs=$cron_for_obs/$cron_check_obs/$cron_done_obs exp=$sha_cron_for/$sha_cron_check/$sha_cron_done excerpt=[$cron_for_line | $cron_check_line | $cron_done_line]"
  echo "  anchors fail-closed: ok=$broken_ok lines=$broken_if_no/$broken_echo_no/$broken_fail_no obs=$broken_if_obs/$broken_echo_obs/$broken_fail_obs exp=$sha_broken_if/$sha_broken_echo/$sha_broken_fail excerpt=[$broken_if_line | $broken_echo_line | $broken_fail_line]"
  echo "  anchors position: ok=$position_ok result_no=$result_no parity_no=$parity_no cron_done_no=$cron_done_no broken_fail_no=$broken_fail_no"
  echo "  anchors uniqueness: ok=$uniqueness_ok parity_marker_count=$parity_marker_count cron_for_marker_count=$cron_for_marker_count broken_if_marker_count=$broken_if_marker_count call_line_ok=$call_line_ok"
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

# 2027-01-02 线上事故护栏（详见文件头 cron_node_body 说明）：
# (1) trusted /etc/xianbaoju/Dockerfile 必须与 app Dockerfile 逐字节一致；
# (2) deploy/*-cron.sh 里容器内 node 子目录目标必须已存在于 active 容器 /app 下（解析为空则 fail-closed）。
check "trusted Dockerfile matches app Dockerfile" bash -c "cmp -s /etc/xianbaoju/Dockerfile '$APP_DIR/Dockerfile'"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
ACTIVE_CONTAINER=""
if [ -f "$STATE_DIR/bluegreen.active" ]; then
  ACTIVE_CONTAINER=$(cut -d'|' -f1 "$STATE_DIR/bluegreen.active" 2>/dev/null || true)
fi
[ -n "$ACTIVE_CONTAINER" ] || ACTIVE_CONTAINER="ciying-web"
broken_cron="$(cron_parse_broken)"
if [ -n "$broken_cron" ]; then
  echo "FAIL  cron container node targets parsed (${broken_cron}: docker exec+node 但解析不出目标，解析规则被改坏？)"
  fail=1
else
  for cron_target in $(cron_targets); do
    check "cron target in container: $cron_target" docker exec "$ACTIVE_CONTAINER" test -f "/app/$cron_target"
  done
fi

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
