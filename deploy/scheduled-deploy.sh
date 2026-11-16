#!/usr/bin/env bash
# Scheduled / manual deploy with build-switch separation.
#
#   scheduled-deploy.sh                 # cron path: take newest verified package from queue
#   scheduled-deploy.sh --check         # list queued packages (read-only)
#   scheduled-deploy.sh --now <pkg.tar.gz>   # deploy a specific package immediately
#
# Why this exists:
#   `docker compose up -d --build` rebuilds the image while the old container is being
#   replaced, so users see 502 for the whole build (~3-5 min). Here the image is built
#   FIRST (running container untouched, because it holds the old image id), then only
#   `up -d --no-deps --wait web` recreates the web container -> sub-second window.
#
# Safety:
#   - queue package must have a sidecar .manifest with CI/commit evidence
#   - package must not contain data/, .env*, artifacts/ or .git/
#   - disk must have >= 3 GB free before building
#   - writes a maintenance marker so self-heal.sh skips probes during the switch
#   - on any failure: restore code + previous image tag + compose up, then drop marker
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
QUEUE_DIR="${QUEUE_DIR:-/tmp/xbj-deploy/queue}"
DONE_DIR="${DONE_DIR:-/tmp/xbj-deploy/done}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
MAINTENANCE="$STATE_DIR/deploy-maintenance"
LOCK_FILE="$STATE_DIR/scheduled-deploy.lock"
OLD_IMAGE="$STATE_DIR/scheduled-deploy.previous-image"
CODE_BACKUP="$STATE_DIR/scheduled-deploy.code-backup.tar.gz"
LAST="$STATE_DIR/scheduled-deploy.last"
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
if tar -tzf "$PKG" | grep -Eq '(^|/)(data|artifacts|\.deploy-backup|\.git)(/|$)|(^|/)\.env'; then
  log "FAIL package contains forbidden paths (data/.env/artifacts/.git)"
  exit 2
fi
free_gb=$(df -BG / | awk 'NR == 2 { gsub("G", "", $4); print $4 }')
[ "${free_gb:-0}" -ge 3 ] || { log "FAIL disk free ${free_gb}GB < 3GB"; exit 2; }

SHA=$(basename "$PKG" .tar.gz | sed 's/^xianbaoju-//')
start=$(date +%s)
log "DEPLOY_START sha=$SHA pkg=$PKG"
log "EVIDENCE $(tr '\n' ' ' < "$MANIFEST")"

rollback() {
  log "ROLLBACK begin"
  if [ -s "$CODE_BACKUP" ]; then
    tar -xzf "$CODE_BACKUP" -C "$APP_DIR" || true
    chmod +x "$APP_DIR"/deploy/*.sh 2>/dev/null || true
  fi
  if [ -s "$OLD_IMAGE" ]; then
    old=$(cat "$OLD_IMAGE")
    docker tag "$old" ciying-xianbao:latest 2>/dev/null || true
  fi
  (cd "$APP_DIR" && docker compose --env-file .env.local up -d --no-deps web) 2>>"$LOG" || true
  rm -f "$MAINTENANCE"
  log "ROLLBACK done"
}
fail() { log "FAIL $1"; rollback; exit 2; }

# self-heal must not restart web while we swap containers
date -u +%FT%TZ > "$MAINTENANCE"

# backup current code and the image id the running container was built from
tar -czf "$CODE_BACKUP" \
  --exclude=./data --exclude=./node_modules --exclude=./.next \
  --exclude=./.deploy-backup --exclude=./backups \
  -C "$APP_DIR" . || fail "code backup"
docker images --no-trunc --format '{{.ID}}' ciying-xianbao:latest | head -1 > "$OLD_IMAGE"
[ -s "$OLD_IMAGE" ] || fail "record previous image id"

# apply new source, then build WITHOUT touching the running container
tar -xzf "$PKG" -C "$APP_DIR" || fail "unpack package"
chmod +x "$APP_DIR"/deploy/*.sh
(cd "$APP_DIR" && docker compose --env-file .env.local build web backup) >>"$LOG" 2>&1 ||
  fail "docker compose build"

# switch: image already built -> only container recreation, ~1-3s
(cd "$APP_DIR" && docker compose --env-file .env.local up -d --no-deps --wait web) >>"$LOG" 2>&1 ||
  fail "docker compose up web"
# backup sidecar uses the same image; recreating it does not affect traffic
(cd "$APP_DIR" && docker compose --env-file .env.local up -d --no-deps backup) >>"$LOG" 2>&1 ||
  log "WARN backup sidecar recreate failed (traffic unaffected)"

# accept: nginx front door + direct health + CSP header
code=""
for _ in $(seq 1 12); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1/api/health 2>/dev/null || true)
  [ "$code" = "200" ] && break
  sleep 2
done
[ "$code" = "200" ] || fail "front door health=$code"
health=$(curl -s -m 5 http://127.0.0.1:3000/api/health 2>/dev/null || true)
printf '%s' "$health" | grep -q '"ok":true' || fail "app health=$health"
home=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
[ "$home" = "200" ] || fail "home=$home"
curl -sSI -m 5 http://127.0.0.1/ 2>/dev/null | grep -qi '^content-security-policy:' ||
  fail "CSP header missing"

# success: drop marker, archive this and all older queued packages
rm -f "$MAINTENANCE"
mv "$PKG" "$DONE_DIR/"
mv "$MANIFEST" "$DONE_DIR/"
for old in "$QUEUE_DIR"/xianbaoju-*.tar.gz; do
  [ -e "$old" ] || continue
  mv "$old" "$DONE_DIR/" 2>/dev/null || true
  mv "${old%.tar.gz}.manifest" "$DONE_DIR/" 2>/dev/null || true
done
printf '%s sha=%s ok=1 window=%ss\n' "$(date -u +%FT%TZ)" "$SHA" "$(( $(date +%s) - start ))" >> "$LAST"
log "DEPLOY_OK sha=$SHA window=$(( $(date +%s) - start ))s"
