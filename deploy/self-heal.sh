#!/usr/bin/env bash
# Emergency self-heal: recover the web service after a sustained crash.
#
# DEFAULT IS ACTIVE (restarts the web container). Pass --dry-run to inspect only.
# Scope: process / health crash ONLY. Content tampering, nginx config drift and
# secret leaks are NOT fixed by a restart -> see docs/INCIDENT-RESPONSE.md.
#
# Safety properties (reviewed 2026-11-14, post-review fixes included):
#  - never reuses deploy/health-cron.sh mixed state; own counter + own lock
#  - own probe: nginx front door 200, app health, container health
#  - CSP header loss is reported as a WARN (tamper signal), never a restart reason
#  - cooldown: at most MAX_RESTARTS restarts per WINDOW_SEC, count|window_start,
#    and clock rollback resets the window (no permanent silent freeze)
#  - never restarts while a collection worker holds its flock (double check)
#  - restart child does not inherit our lock fds
#  - dry-run never writes cooldown state
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
LOG="${LOG:-/var/log/xianbaoju-self-heal.log}"
FAILS_FILE="$STATE_DIR/self-heal.fails"
COOL_FILE="$STATE_DIR/self-heal.cooldown"
LOCK_FILE="$STATE_DIR/self-heal.lock"
FAIL_THRESHOLD=2
WINDOW_SEC=1800
MAX_RESTARTS=2
WAIT_AFTER_RESTART=20
DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then DRY_RUN=1; fi

mkdir -p "$STATE_DIR"
touch "$LOG" 2>/dev/null || true
chmod 600 "$LOG" 2>/dev/null || true
exec 9>"$LOCK_FILE"
if ! flock -n 9; then echo "self-heal already running"; exit 0; fi

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }

csp_ok() {
  local csp
  csp=$(curl -sSI -m 8 http://127.0.0.1/ 2>/dev/null | tr -d '\r' | grep -ci '^content-security-policy:' || true)
  [ "${csp:-0}" -ge 1 ]
}

probe_ok() {
  local code body health
  code=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
  [ "$code" = "200" ] || return 1
  body=$(curl -s -m 8 http://127.0.0.1:3000/api/health 2>/dev/null || true)
  printf '%s' "$body" | grep -q '"ok":true' || return 1
  health=$(docker inspect ciying-web --format '{{.State.Health.Status}}' 2>/dev/null || true)
  [ "$health" = "healthy" ] || return 1
  return 0
}

worker_busy() {
  local l
  for l in /var/lock/xianbaoju-worker-main.lock /var/lock/xianbaoju-worker-cjx8.lock; do
    [ -e "$l" ] || continue
    exec 8>"$l"
    if ! flock -n 8; then return 0; fi
    flock -u 8 2>/dev/null || true
  done
  return 1
}

read_num() { if [ -f "$1" ]; then cat "$1" 2>/dev/null || echo 0; else echo 0; fi; }

if ! csp_ok; then
  log "WARN CSP header missing on front door (tamper/config signal, NO restart)"
fi

fails=$(read_num "$FAILS_FILE")
case "$fails" in ''|*[!0-9]*) fails=0 ;; esac

if probe_ok; then
  if [ "$fails" -ne 0 ]; then log "RECOVERED (counter reset)"; fi
  echo 0 > "$FAILS_FILE"
  exit 0
fi

fails=$((fails + 1))
echo "$fails" > "$FAILS_FILE"
log "PROBE_FAILED $fails/$FAIL_THRESHOLD"
if [ "$fails" -lt "$FAIL_THRESHOLD" ]; then exit 0; fi

if worker_busy; then
  log "SKIP restart: collection worker busy"
  exit 0
fi

now=$(date +%s)
count=0
start=$now
if [ -f "$COOL_FILE" ]; then
  IFS='|' read -r count start < "$COOL_FILE" || true
fi
case "$count" in ''|*[!0-9]*) count=0 ;; esac
case "$start" in ''|*[!0-9]*) start=$now ;; esac
if [ "$now" -lt "$start" ] || [ $((now - start)) -gt "$WINDOW_SEC" ]; then
  count=0
  start=$now
fi
if [ "$count" -ge "$MAX_RESTARTS" ]; then
  log "COOLDOWN: $count restarts in window, human action required"
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  log "DRY_RUN: would restart web (no cooldown state written)"
  echo "DRY_RUN: would run: cd $APP_DIR && docker compose --env-file .env.local restart web"
  exit 0
fi

# TOCTOU: re-check right before the action; a worker may have taken the lock.
if worker_busy; then
  log "SKIP restart: worker became busy"
  exit 0
fi

log "ACTION: docker compose restart web"
if ! (cd "$APP_DIR" && docker compose --env-file .env.local restart web) 8>&- 9>&- >> "$LOG" 2>&1; then
  log "RESTART_FAILED"
  exit 1
fi
count=$((count + 1))
printf '%s|%s\n' "$count" "$start" > "$COOL_FILE"
sleep "$WAIT_AFTER_RESTART"
if probe_ok; then
  log "RESTART_OK probe green"
  echo 0 > "$FAILS_FILE"
else
  log "RESTART_PENDING probe still red"
fi
