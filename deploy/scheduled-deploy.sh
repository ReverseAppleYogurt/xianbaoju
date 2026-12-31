#!/usr/bin/env bash
# Scheduled / manual BLUE-GREEN deploy with zero user-visible container-restart gap.
#
#   scheduled-deploy.sh                 # cron: newest verified package from queue
#   scheduled-deploy.sh --check         # list queued packages (read-only)
#   scheduled-deploy.sh --now <pkg.tar.gz>
#
# Flow:
#   build image (running container unaffected) -> start STANDBY container on other port
#   -> health-check standby -> atomically switch nginx upstream -> nginx -s reload (no
#   dropped connections) -> verify front door -> drain old container -> refresh baseline
#
# Safety:
#   - queue package must have a sidecar .manifest with CI/commit evidence
#   - package must not contain data/, .env*, artifacts/ or .git/
#   - disk >= MIN_FREE_GB (default 12GB), nginx must already be migrated to `proxy_pass http://xbj_backend`
#   - if disk is low: conservative prune (build cache + dangling images) before build, then recheck
#   - maintenance marker makes self-heal.sh skip probes during the switch
#   - on any failure: switch upstream back, stop standby, restore code + image tag
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
QUEUE_DIR="${QUEUE_DIR:-/tmp/xbj-deploy/queue}"
DONE_DIR="${DONE_DIR:-/tmp/xbj-deploy/done}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
# #63 (2026-12-31)：失败回滚/过期包隔离目录（只隔离不删除，供人工审计）。
STALE_DIR="$STATE_DIR/stale-packages"
MAINTENANCE="$STATE_DIR/deploy-maintenance"
LOCK_FILE="$STATE_DIR/scheduled-deploy.lock"
OLD_IMAGE="$STATE_DIR/scheduled-deploy.previous-image"
CODE_BACKUP="$STATE_DIR/scheduled-deploy.code-backup.tar.gz"
ACTIVE_FILE="$STATE_DIR/bluegreen.active"
LAST="$STATE_DIR/scheduled-deploy.last"
UPSTREAM_CONF="${UPSTREAM_CONF:-/etc/nginx/conf.d/xianbaoju-upstream.conf}"
UPSTREAM_TMP="$STATE_DIR/xianbaoju-upstream.tmp"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/xianbaoju}"
# 信任根路径硬编码：不允许环境变量把验签密钥重定向到 deploy 可控文件。
HMAC_SECRET_FILE=/etc/xianbaoju/cd-package.hmac
TRUSTED_COMPOSE=/etc/xianbaoju/docker-compose.yml
DRAIN_SEC="${DRAIN_SEC:-30}"
MIN_FREE_GB="${MIN_FREE_GB:-12}"
LOG="${LOG:-/var/log/xianbaoju-scheduled-deploy.log}"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }
mkdir -p "$QUEUE_DIR" "$DONE_DIR" "$STATE_DIR"
touch "$LOG"
chmod 600 "$LOG" 2>/dev/null || true

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "SKIP another scheduled deploy holds the lock"
  exit 0
fi

if [ "${1:-}" = "--check" ]; then
  ls -1 "$QUEUE_DIR"/xianbaoju-*.tar.gz 2>/dev/null || true
  log "CHECK done"
  exit 0
fi

if [ "${1:-}" = "--now" ]; then
  PKG="${2:-}"
  [ -n "$PKG" ] || { log "FAIL --now requires a package path"; exit 2; }
  # CD 降权（2026-12-07）：sudoers 只放行 queue 下的包；这里再逐字校验参数，
  # 防止调用方传入任意路径让 root 解包攻击者自备的 tar。格式固定为
  # /tmp/xbj-deploy/queue/xianbaoju-<40 位十六进制>.tar.gz。
  if ! printf '%s' "$PKG" | grep -Eq '^/tmp/xbj-deploy/queue/xianbaoju-[0-9a-f]{40}\.tar\.gz$'; then
    log "FAIL --now package path not in queue canonical form: $PKG"
    exit 2
  fi
else
  PKG=$(ls -1t "$QUEUE_DIR"/xianbaoju-*.tar.gz 2>/dev/null | head -1 || true)
  if [ -z "$PKG" ]; then
    log "SKIP no package in queue"
    exit 0
  fi
fi

[ -s "$PKG" ] || { log "FAIL package missing or empty: $PKG"; exit 2; }
MANIFEST="${PKG%.tar.gz}.manifest"
[ -s "$MANIFEST" ] || { log "FAIL missing evidence manifest: $MANIFEST"; exit 2; }
# #63 (2026-12-31)：cron 锚点守卫——queue 滞留旧包若已被 .deploy-anchor 覆盖
# （包 SHA 与锚点 HEAD 相同，或包上传时间早于锚点部署完成时间 = 已被后代提交
# 部署覆盖）就移出 queue 隔离到 stale-packages，防止 cron 降级部署
# （2026-12-30 实锤回放 12-23 旧包）。仅 cron 分支生效，--now 一字不改；
# 锚点缺失/解析失败按无守卫处理（只有能证明「已部署」才 SKIP，fail-open 到
# 正常部署），不放宽 manifest/HMAC/磁盘/链接等任何其他校验。
name_sha=$(basename "$PKG" .tar.gz | sed 's/^xianbaoju-//')
if [ "${1:-}" != "--now" ]; then
  ANCHOR_SHA=$(sed -n 's/^HEAD=//p' "$APP_DIR/.deploy-anchor" 2>/dev/null | awk '{print $1}' || true)
  ANCHOR_AT=$(sed -n 's/^HEAD=.* DEPLOYED_AT_UTC=\([^ ]\{1,\}\).*/\1/p' "$APP_DIR/.deploy-anchor" 2>/dev/null | head -n 1 || true)
  anchor_stale=0
  # 条件 A：包 SHA 与锚点 HEAD 相同 = 已部署过。
  if [ -n "${ANCHOR_SHA:-}" ] && [ "$name_sha" = "$ANCHOR_SHA" ]; then
    anchor_stale=1
  fi
  # 条件 B：包上传时间早于锚点部署完成时间 = 已被后代提交部署覆盖。
  if [ "$anchor_stale" -eq 0 ] && [ -n "${ANCHOR_AT:-}" ]; then
    anchor_epoch=$(date -u -d "$ANCHOR_AT" +%s 2>/dev/null || true)
    pkg_epoch=$(stat -c %Y "$PKG" 2>/dev/null || true)
    if [ -n "${anchor_epoch:-}" ] && [ -n "${pkg_epoch:-}" ] &&
      [ "$pkg_epoch" -lt "$anchor_epoch" ]; then
      anchor_stale=1
    fi
  fi
  if [ "$anchor_stale" -eq 1 ]; then
    mkdir -p "$STALE_DIR"
    mv "$PKG" "$STALE_DIR/" 2>/dev/null || true
    if [ -f "$MANIFEST" ]; then
      mv "$MANIFEST" "$STALE_DIR/" 2>/dev/null || true
    fi
    log "SKIP stale package sha=$name_sha anchor=${ANCHOR_SHA:-unknown}"
    exit 0
  fi
fi
# CD 降权 P0：先验证包内容与 commit 绑定 HMAC，再做任何 root 解包/构建。
# 入口约束：拒绝 deploy/（root cron/sudoers 信任目录）、compose/Dockerfile（root docker 信任输入）、
# 绝对路径、.. 与链接条目。
if tar -tzf "$PKG" | grep -Eq '(^|/)(deploy|data|artifacts|\.deploy-backup|\.git)(/|$)|(^|/)\.env|(^|/)\.\.(/|$)|^/|(^|/)docker-compose\.yml$|(^|/)Dockerfile$'; then
  log "FAIL package contains forbidden paths (deploy/compose/Dockerfile/data/.env/artifacts/.git/dotdot/absolute)"
  exit 2
fi
if tar -tvzf "$PKG" | grep -Eq '^[lh]'; then
  log "FAIL package contains symlink/hardlink entries"
  exit 2
fi
manifest_value() { sed -n "s/^$1=//p" "$MANIFEST" | tail -n 1; }
manifest_sha=$(manifest_value commit)
[ -n "$manifest_sha" ] && [ "$manifest_sha" = "$name_sha" ] ||
  { log "FAIL manifest commit mismatch name=$name_sha manifest=$manifest_sha"; exit 2; }
actual_sha=$(sha256sum "$PKG" | awk '{print $1}')
manifest_digest=$(manifest_value sha256)
[ -n "$manifest_digest" ] && [ "$actual_sha" = "$manifest_digest" ] ||
  { log "FAIL package sha256 mismatch"; exit 2; }
[ -r "$HMAC_SECRET_FILE" ] || { log "FAIL HMAC secret missing: $HMAC_SECRET_FILE"; exit 2; }
hmac_owner=$(stat -c '%U:%G' "$HMAC_SECRET_FILE")
hmac_mode=$(stat -c '%a' "$HMAC_SECRET_FILE")
[ "$hmac_owner" = "root:root" ] && [ "$hmac_mode" = "600" ] ||
  { log "FAIL HMAC secret not root-only: owner=$hmac_owner mode=$hmac_mode"; exit 2; }
hmac_secret=$(cat "$HMAC_SECRET_FILE")
expected_hmac=$( { printf 'commit=%s\n' "$manifest_sha"; cat "$PKG"; } | openssl dgst -sha256 -hmac "$hmac_secret" -hex | awk '{print $NF}' )
manifest_hmac=$(manifest_value hmac_sha256)
[ -n "$manifest_hmac" ] && [ "$expected_hmac" = "$manifest_hmac" ] ||
  { log "FAIL package HMAC mismatch"; exit 2; }
free_mb=$(df -BM / | awk 'NR == 2 { gsub("M", "", $4); print $4 }')
free_gb=$(( ${free_mb:-0} / 1024 ))
log "DISK_PREFLY free=${free_gb}GB min=${MIN_FREE_GB}GB"
if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ]; then
  # Only when space is short: drop build cache and dangling images, never tagged
  # images (ciying-xianbao:latest / :rollback must survive for rollback).
  log "DISK_LOW conservative prune before build"
  docker builder prune -af >>"$LOG" 2>&1 || { log "FAIL docker builder prune"; exit 2; }
  docker image prune -f >>"$LOG" 2>&1 || { log "FAIL docker image prune"; exit 2; }
  # #58: 仅在 prune 后仍低于 MIN_FREE_GB 时，保守压缩备份目录里的未压缩旧 .db。
  # 只动白名单内、非最新、5 分钟前写入的 .db；绝不碰 .db.gz、不降阈值、不因单文件失败中断复核。
  compact_backup_dbs() {
    local backup_dir="$APP_DIR/backups" stat_line name f tmp before_mb after_mb freed_mb
    if [ ! -d "$backup_dir" ] || [ -L "$backup_dir" ]; then
      log "DISK_BACKUP_COMPACT file=- freed_mb=0 reason=backup-dir-unsafe path=$backup_dir"
      return 0
    fi
    stat_line=$(stat -c '%a %u' -- "$backup_dir" 2>/dev/null || true)
    if [ "$stat_line" != "700 999" ]; then
      log "DISK_BACKUP_COMPACT file=- freed_mb=0 reason=backup-dir-perms stat=$stat_line path=$backup_dir"
      return 0
    fi
    local -a names=()
    mapfile -t names < <(
      find "$backup_dir" -maxdepth 1 -type f \
        -name 'zhxb-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*.db' \
        ! -name 'zhxb-user-delete-*' ! -name '*.gz.tmp' \
        -printf '%f\n' | LC_ALL=C sort -r
    )
    if [ "${#names[@]}" -le 1 ]; then
      log "DISK_BACKUP_COMPACT file=- freed_mb=0 reason=no-candidates count=${#names[@]}"
      return 0
    fi
    # names 按文件名倒序，跳过最新一份（备份保留），再逐份检查时间戳与压缩产物。
    for name in "${names[@]:1}"; do
      f="$backup_dir/$name"
      if [ -z "$(find "$f" -maxdepth 0 -type f -mmin +5 -print -quit 2>/dev/null)" ]; then
        log "DISK_BACKUP_COMPACT file=$name freed_mb=0 reason=too-recent"
        continue
      fi
      if [ -e "$f.gz" ] || [ -L "$f.gz" ]; then
        log "DISK_BACKUP_COMPACT file=$name freed_mb=0 reason=gz-exists"
        continue
      fi
      before_mb=$(df -BM -- "$backup_dir" | awk 'NR == 2 { gsub("M", "", $4); print $4 }')
      tmp="$f.gz.$$.tmp"
      if ( umask 077; gzip -1 -c -- "$f" > "$tmp" ) &&
         chmod 600 -- "$tmp" &&
         chown 999:999 -- "$tmp" &&
         [ -s "$tmp" ] &&
         gzip -t -- "$tmp" &&
         mv -n -- "$tmp" "$f.gz" 2>/dev/null &&
         [ ! -e "$tmp" ]; then
        rm -f -- "$f"
        after_mb=$(df -BM -- "$backup_dir" | awk 'NR == 2 { gsub("M", "", $4); print $4 }')
        freed_mb=$(( ${before_mb:-0} - ${after_mb:-0} ))
        [ "$freed_mb" -ge 0 ] || freed_mb=0
        log "DISK_BACKUP_COMPACT file=$name freed_mb=$freed_mb"
      else
        log "DISK_BACKUP_COMPACT file=$name freed_mb=0 reason=compact-failed (original .db kept)"
        rm -f -- "$tmp" 2>/dev/null || true
      fi
    done
  }
  compact_backup_dbs
  free_mb=$(df -BM / | awk 'NR == 2 { gsub("M", "", $4); print $4 }')
  free_gb=$(( ${free_mb:-0} / 1024 ))
  log "DISK_AFTER_PRUNE free=${free_gb}GB"
fi
[ "${free_gb:-0}" -ge "$MIN_FREE_GB" ] ||
  { log "FAIL disk free ${free_gb}GB < ${MIN_FREE_GB}GB after conservative prune"; exit 2; }
grep -q 'proxy_pass http://xbj_backend;' "$NGINX_SITE" ||
  { log "FAIL nginx site not migrated to xbj_backend upstream"; exit 2; }

read_active() {
  if [ -s "$ACTIVE_FILE" ]; then cat "$ACTIVE_FILE"; else printf 'ciying-web|3000'; fi
}
write_upstream() {
  local port="$1"
  printf '# managed by deploy/scheduled-deploy.sh; do not edit by hand\nupstream xbj_backend {\n    server 127.0.0.1:%s;\n}\n' "$port" > "$UPSTREAM_TMP"
  install -m 644 "$UPSTREAM_TMP" "$UPSTREAM_CONF"
}

active_line=$(read_active)
ACTIVE_NAME="${active_line%%|*}"
ACTIVE_PORT="${active_line##*|}"
if [ "$ACTIVE_PORT" = "3000" ]; then
  STANDBY_NAME="ciying-web-g"
  STANDBY_PORT="3001"
  STANDBY_SERVICE="web-g"
else
  STANDBY_NAME="ciying-web"
  STANDBY_PORT="3000"
  STANDBY_SERVICE="web"
fi

SHA=$(basename "$PKG" .tar.gz | sed 's/^xianbaoju-//')
start=$(date +%s)
log "DEPLOY_START sha=$SHA pkg=$PKG active=$ACTIVE_NAME:$ACTIVE_PORT standby=$STANDBY_NAME:$STANDBY_PORT service=$STANDBY_SERVICE"
log "EVIDENCE $(tr '\n' ' ' < "$MANIFEST")"

rolled_back=0
# 覆盖式 tar 只能带回旧文件、带不走新版本新增的文件；回滚时先按备份清单清理，
# 再覆盖还原，避免新路由/组件残造成「假回滚」。只清代码树，data/backups/.env* 等保留。
restore_code_exact() {
  [ -s "$CODE_BACKUP" ] || return 1
  local tmp allowed rc
  tmp=$(mktemp -d) || return 1
  allowed=$(mktemp) || { rm -rf "$tmp"; return 1; }
  # 先在临时目录完整解包并生成备份清单：校验失败时不动线上代码树。
  if ! tar -xzf "$CODE_BACKUP" -C "$tmp" ||
     ! (cd "$tmp" && find . -type f -printf '%P\n' | sort -u > "$allowed"); then
    rm -rf "$tmp" "$allowed"; return 1
  fi
  # 顺序至关重要：先把旧文件全部覆盖回去，再删除新版本独有文件。
  # 解包中途失败就返回，清理步骤不会先把代码树删成半残。
  tar -xzf "$CODE_BACKUP" -C "$APP_DIR" || { rm -rf "$tmp" "$allowed"; return 1; }
  find "$APP_DIR" \
    \( -path "$APP_DIR/data" -o -path "$APP_DIR/node_modules" -o -path "$APP_DIR/.next" \
       -o -path "$APP_DIR/backups" -o -path "$APP_DIR/artifacts" \
       -o -path "$APP_DIR/.deploy-backup" -o -path "$APP_DIR/test-results" \
       -o -path "$APP_DIR/playwright-report" -o -name '.env*' \) -prune -o \
    -type f -print0 | while IFS= read -r -d '' f; do
      rel="${f#$APP_DIR/}"
      grep -Fxq -- "$rel" "$allowed" || rm -f -- "$f"
    done
  rc=$?
  rm -rf "$tmp" "$allowed"
  return "$rc"
}

rollback() {
  [ "$rolled_back" -eq 1 ] && return 0
  rolled_back=1
  log "ROLLBACK begin"
  # restore traffic to the old backend first
  if [ -n "${ACTIVE_PORT:-}" ]; then
    write_upstream "$ACTIVE_PORT" || true
    nginx -t >/dev/null 2>&1 && nginx -s reload || true
  fi
  # stop the standby container if it was started
  docker stop "$STANDBY_NAME" >/dev/null 2>&1 || true
  docker rm "$STANDBY_NAME" >/dev/null 2>&1 || true
  if [ -s "$CODE_BACKUP" ]; then
    if ! restore_code_exact; then
      log "WARN 精确回滚失败，执行覆盖解包兜底（可能残留新版本文件）"
      tar -xzf "$CODE_BACKUP" -C "$APP_DIR" ||
        log "ERROR 兜底解包失败，需人工从 $CODE_BACKUP 恢复"
    fi
    chmod +x "$APP_DIR"/deploy/*.sh 2>/dev/null || true
  fi
  # Restore the pointer the next deploy / self-heal will use. An image ID alone is
  # NOT enough: compose build names three services onto one tag and the previous
  # image can be pruned away (observed in the after-switch rollback drill), so a
  # dedicated backup tag is taken before build and preferred here.
  printf '%s|%s\n' "$ACTIVE_NAME" "$ACTIVE_PORT" > "$ACTIVE_FILE" || true
  if docker image inspect ciying-xianbao:rollback >/dev/null 2>&1; then
    docker tag ciying-xianbao:rollback ciying-xianbao:latest || true
  elif [ -s "$OLD_IMAGE" ]; then
    old=$(cat "$OLD_IMAGE")
    if docker image inspect "$old" >/dev/null 2>&1; then
      docker tag "$old" ciying-xianbao:latest || true
    fi
  fi
  # #63 (2026-12-31)：回滚后把失败包与其 manifest 移出 queue 隔离到
  # stale-packages，防止 cron 下一轮把滞留旧包再次部署造成降级（只隔离不删除）。
  if [ -f "$PKG" ]; then
    mkdir -p "$STALE_DIR" 2>/dev/null || true
    mv "$PKG" "$STALE_DIR/" 2>/dev/null || true
  fi
  if [ -f "$MANIFEST" ]; then
    mv "$MANIFEST" "$STALE_DIR/" 2>/dev/null || true
  fi
  log "ROLLBACK quarantine package $(basename "${PKG:-unknown}") into $STALE_DIR"
  rm -f "$MAINTENANCE"
  log "ROLLBACK done"
}
fail() { log "FAIL $1"; rollback; exit 2; }

# self-heal must not restart web while we swap backends
date -u +%FT%TZ > "$MAINTENANCE"
# 纵深兜底：任何退出路径都必须清掉维护标记，否则 self-heal 永久 SKIP（幂等）
trap 'rm -f "$MAINTENANCE"' EXIT

tar -czf "$CODE_BACKUP" \
  --exclude=./data --exclude=./node_modules --exclude=./.next \
  --exclude=./.deploy-backup --exclude=./backups \
  -C "$APP_DIR" . || fail "code backup"
docker images --no-trunc --format '{{.ID}}' ciying-xianbao:latest | head -1 > "$OLD_IMAGE"
[ -s "$OLD_IMAGE" ] || fail "record previous image id"

# CD 降权（2026-12-07）：拒绝 setuid/setgid 成员；解包时不继承归档里的
# owner/mode，避免 deploy 用户自备的包以 root 解出 setuid 文件形成提权。
# tar -tvzf 第一列是 10 位权限串，第 4/7 位为 s/S 即 setuid/setgid。
if tar -tvzf "$PKG" | awk '{ p = substr($1, 1, 10); if (substr(p,4,1) ~ /[sS]/ || substr(p,7,1) ~ /[sS]/) { print; found = 1 } } END { exit(found ? 0 : 1) }' | grep -q .; then
  fail "package contains setuid/setgid bits"
fi
# 不加 --keep-directory-symlink：tar 默认用真实目录替换既有目录符号链接，
# 避免 APP_DIR 内遗留链接把 root 解包写出代码树。
tar -xzf "$PKG" -C "$APP_DIR" --no-same-owner --no-same-permissions || fail "unpack package"
chmod +x "$APP_DIR"/deploy/*.sh
# Keep a stable tag pointing at the pre-build image. Three services share one
# `latest` tag, so each build overwrites it and the old image ID may be pruned.
docker tag ciying-xianbao:latest ciying-xianbao:rollback 2>/dev/null ||
  log "WARN no previous latest to tag as rollback"
# root-owned 固定 compose：CD 包不能提供 docker 的信任输入；相对路径仍按 APP_DIR 解析。
COMPOSE_ARGS=(-f "$TRUSTED_COMPOSE" --project-directory "$APP_DIR" --env-file "$APP_DIR/.env.local")
[ -f "$TRUSTED_COMPOSE" ] || fail "trusted compose missing: $TRUSTED_COMPOSE"
(cd "$APP_DIR" && docker compose "${COMPOSE_ARGS[@]}" build web web-g backup) >>"$LOG" 2>&1 ||
  fail "docker compose build"

# start the STANDBY SERVICE on the idle port; the old container keeps serving traffic.
# Two separate compose services are essential: reusing one service with a changed
# container_name makes compose Recreate (i.e. stop) the live container first.
(cd "$APP_DIR" && docker compose "${COMPOSE_ARGS[@]}" up -d --no-deps --wait "$STANDBY_SERVICE") >>"$LOG" 2>&1 ||
  fail "start standby service $STANDBY_SERVICE"
sb=""
for _ in $(seq 1 12); do
  sb=$(curl -s -m 5 "http://127.0.0.1:$STANDBY_PORT/api/health" 2>/dev/null || true)
  printf '%s' "$sb" | grep -q '"ok":true' && break
  sleep 2
done
printf '%s' "$sb" | grep -q '"ok":true' || fail "standby health=$sb"

# atomic upstream switch + graceful reload (existing connections keep old workers)
write_upstream "$STANDBY_PORT" || fail "write nginx upstream"
nginx -t >/dev/null 2>&1 || fail "nginx config test"
nginx -s reload || fail "nginx reload"
# ACTIVE_FILE is only committed after ALL acceptance checks pass; rollback() writes
# the old value back otherwise (writing it here made the after-switch rollback drill
# leave a stale "active=standby" pointer even though traffic was rolled back).

code=""
for _ in $(seq 1 12); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
  [ "$code" = "200" ] && break
  sleep 2
done
[ "$code" = "200" ] || fail "front door health=$code"
health=$(curl -s -m 5 "http://127.0.0.1:$STANDBY_PORT/api/health" 2>/dev/null || true)
printf '%s' "$health" | grep -q '"ok":true' || fail "app health=$health"
home=""
for attempt in 1 2 3; do
  home=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
  log "HOME_RETRY attempt=$attempt code=$home"
  [ "$home" = "200" ] && break
  sleep 2
done
[ "$home" = "200" ] || fail "home=$home"
# #59: GET + 3 次有界重试（nginx reload 瞬态超时不误回滚），仍要求 200 + 非空 enforce CSP。
csp_ok=0
for csp_attempt in 1 2 3; do
  csp_out=$(curl -sS -D - -o /dev/null --connect-timeout 3 --max-time 15 -w '\nCSP_HTTP=%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
  csp_code=$(printf '%s\n' "$csp_out" | tr -d '\r' | sed -n 's/^CSP_HTTP=//p' | tail -n 1 || true)
  csp_enforce=$(printf '%s\n' "$csp_out" | tr -d '\r' | grep -m 1 -i '^content-security-policy:' || true)
  csp_value=$(printf '%s' "${csp_enforce#*:}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  if [ "$csp_code" = "200" ] && [ -n "$csp_value" ]; then
    csp_ok=1
    log "CSP_OK attempt=$csp_attempt code=$csp_code enforce=present"
    break
  fi
  log "CSP_RETRY attempt=$csp_attempt code=${csp_code:-none}"
  sleep 2
done
[ "$csp_ok" -eq 1 ] || fail "CSP header missing"

# all acceptance checks passed: now commit the new active backend
printf '%s|%s\n' "$STANDBY_NAME" "$STANDBY_PORT" > "$ACTIVE_FILE"

# success: refresh integrity baseline (code tree just changed), drain old container
bash "$APP_DIR/deploy/integrity-baseline.sh" init >>"$LOG" 2>&1 ||
  log "WARN integrity baseline refresh failed (run manually)"
rm -f "$MAINTENANCE"
mv "$PKG" "$DONE_DIR/"
mv "$MANIFEST" "$DONE_DIR/"
# 只归档本次消费的包：其余排队 SHA 必须留给下一轮调度，不能静默丢弃。
printf '%s sha=%s ok=1 window=%ss active=%s\n' \
  "$(date -u +%FT%TZ)" "$SHA" "$(( $(date +%s) - start ))" "$STANDBY_NAME" >> "$LAST"
log "DEPLOY_OK sha=$SHA window=$(( $(date +%s) - start ))s active=$STANDBY_NAME:$STANDBY_PORT"

# let existing SSE connections finish before draining the old container
sleep "$DRAIN_SEC"
docker stop "$ACTIVE_NAME" >/dev/null 2>&1 && docker rm "$ACTIVE_NAME" >/dev/null 2>&1 &&
  log "DRAINED old=$ACTIVE_NAME" || log "WARN drain old=$ACTIVE_NAME failed (manual cleanup)"
