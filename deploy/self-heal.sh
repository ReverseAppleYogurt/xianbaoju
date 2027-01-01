#!/usr/bin/env bash
# Emergency self-heal with three levels.
#
#   L1  docker compose restart web            (fastest; process / health crash)
#   L2  docker compose up -d + nginx restart  (re-read env / rebuild container / nginx wedged)
#   L3  systemctl reboot                      (whole host wedged; OFF by default)
#
# DEFAULT IS ACTIVE (L1/L2); L3 reboot is opt-in via ALLOW_REBOOT=1.
# --dry-run prints the plan only and never writes cooldown / reboot state.
# Scope: availability only. Content tampering / nginx drift / DNS hijack are NOT
# fixed by restart -> docs/INCIDENT-RESPONSE.md.
#
# Safety:
#  - own probe (nginx 200 + latency + CSP warn + app health + container healthy)
#  - own failure counter, own lock, cooldown per level (count|window_start)
#  - clock rollback resets the window (no permanent silent freeze)
#  - never restarts while a collection worker holds its flock (double check)
#  - restart children do not inherit lock fds
#  - L3 requires fails>=3, ALLOW_REBOOT=1, 6h cooldown, sync + logger + pending marker
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
LOG="${LOG:-/var/log/xianbaoju-self-heal.log}"
FAILS_FILE="$STATE_DIR/self-heal.fails"
L1_FILE="$STATE_DIR/self-heal.l1"
L2_FILE="$STATE_DIR/self-heal.l2"
L3_FILE="$STATE_DIR/self-heal.l3"
PENDING="$STATE_DIR/self-heal.reboot-pending"
LOCK_FILE="$STATE_DIR/self-heal.lock"
FAIL_THRESHOLD=2
L1_WINDOW=1800
L1_MAX=2
L2_WINDOW=3600
L2_MAX=1
L3_WINDOW=21600
L3_MAX=1
WAIT_L1=20
WAIT_L2=30
ALLOW_REBOOT="${ALLOW_REBOOT:-0}"
DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then DRY_RUN=1; fi

mkdir -p "$STATE_DIR"
touch "$LOG" 2>/dev/null || true
chmod 600 "$LOG" 2>/dev/null || true
exec 9>"$LOCK_FILE"
if ! flock -n 9; then echo "self-heal already running"; exit 0; fi

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }

# Scheduled deploy writes this marker before swapping containers. Without this guard,
# a probe landing in the ~1-3s gap would trigger L1 `compose restart web` and fight
# the deploy (or reboot the host after 3 failed probes).
MAINTENANCE="${MAINTENANCE:-$STATE_DIR/deploy-maintenance}"
if [ -e "$MAINTENANCE" ]; then
  log "SKIP scheduled deploy maintenance window active"
  exit 0
fi

# Blue-green: health probes and compose recovery must follow the ACTIVE container,
# not always ciying-web (which may be the drained standby after a switch).
ACTIVE_FILE="${ACTIVE_FILE:-$STATE_DIR/bluegreen.active}"
if [ -s "$ACTIVE_FILE" ]; then
  IFS='|' read -r ACTIVE_NAME ACTIVE_PORT < "$ACTIVE_FILE" || true
fi
ACTIVE_NAME="${ACTIVE_NAME:-ciying-web}"
ACTIVE_PORT="${ACTIVE_PORT:-3000}"
case "$ACTIVE_NAME" in
  ciying-web-g) ACTIVE_SERVICE="web-g" ;;
  *) ACTIVE_SERVICE="web" ;;
esac

csp_ok() {
  local csp
  csp=$(curl -sSI -m 8 http://127.0.0.1/ 2>/dev/null | tr -d '\r' | grep -ci '^content-security-policy:' || true)
  [ "${csp:-0}" -ge 1 ]
}

probe_ok() {
  local code took body health
  code=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)
  [ "$code" = "200" ] || return 1
  took=$(curl -s -o /dev/null -m 8 -w '%{time_total}' http://127.0.0.1/ 2>/dev/null || echo 99)
  awk -v t="$took" 'BEGIN { exit !(t < 6) }' || return 1
  body=$(curl -s -m 8 "http://127.0.0.1:$ACTIVE_PORT/api/health" 2>/dev/null || true)
  printf '%s' "$body" | grep -q '"ok":true' || return 1
  health=$(docker inspect "$ACTIVE_NAME" --format '{{.State.Health.Status}}' 2>/dev/null || true)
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

COOL_COUNT=0
COOL_START=0
cool_ok() {
  local f="$1" window="$2" max="$3" now count start
  now=$(date +%s)
  count=0
  start=$now
  if [ -f "$f" ]; then IFS='|' read -r count start < "$f" || true; fi
  case "$count" in ''|*[!0-9]*) count=0 ;; esac
  case "$start" in ''|*[!0-9]*) start=$now ;; esac
  if [ "$now" -lt "$start" ] || [ $((now - start)) -gt "$window" ]; then
    count=0
    start=$now
  fi
  COOL_COUNT=$count
  COOL_START=$start
  [ "$count" -lt "$max" ]
}

record_cool() { printf '%s|%s\n' "$((COOL_COUNT + 1))" "$COOL_START" > "$1"; }

# A previous reboot that came back healthy: clear the marker and log recovery.
if [ -f "$PENDING" ] && probe_ok; then
  log "REBOOT_RECOVERED $(tr '\n' ' ' < "$PENDING")"
  if [ "$DRY_RUN" -eq 0 ]; then rm -f "$PENDING"; fi
fi

if ! csp_ok; then
  log "WARN CSP header missing on front door (tamper/config signal, NO restart)"
fi

# Under --dry-run the failure counter is simulated in memory only so the plan
# level (L1/L2/L3) can be selected without touching any state file.
fails=$(read_num "$FAILS_FILE")
case "$fails" in ''|*[!0-9]*) fails=0 ;; esac

if probe_ok; then
  if [ "$fails" -ne 0 ]; then log "RECOVERED (counter reset)"; fi
  if [ "$DRY_RUN" -eq 0 ]; then echo 0 > "$FAILS_FILE"; fi
  exit 0
fi

fails=$((fails + 1))
if [ "$DRY_RUN" -eq 0 ]; then echo "$fails" > "$FAILS_FILE"; fi
log "PROBE_FAILED $fails/$FAIL_THRESHOLD"
if [ "$fails" -lt "$FAIL_THRESHOLD" ]; then exit 0; fi

if worker_busy; then
  log "SKIP recovery: collection worker busy"
  exit 0
fi

# ---- L1: restart web ----
if cool_ok "$L1_FILE" "$L1_WINDOW" "$L1_MAX"; then
  if [ "$DRY_RUN" -eq 1 ]; then
    log "DRY_RUN L1: would restart $ACTIVE_SERVICE (no state written)"
    echo "DRY_RUN L1: cd $APP_DIR && docker compose --env-file .env.local restart $ACTIVE_SERVICE"
    exit 0
  fi
  log "L1 ACTION: docker compose restart web -> $ACTIVE_SERVICE"
  if (cd "$APP_DIR" && docker compose --env-file .env.local restart "$ACTIVE_SERVICE") 8>&- 9>&- >> "$LOG" 2>&1; then
    record_cool "$L1_FILE"
    sleep "$WAIT_L1"
    if probe_ok; then
      log "L1_OK probe green"
      echo 0 > "$FAILS_FILE"
      exit 0
    fi
  else
    log "L1_FAILED restart command"
  fi
fi

# ---- L2: up -d (re-read env / rebuild container) + nginx restart ----
if cool_ok "$L2_FILE" "$L2_WINDOW" "$L2_MAX"; then
  if [ "$DRY_RUN" -eq 1 ]; then
    log "DRY_RUN L2: would run docker compose up -d $ACTIVE_SERVICE backup and restart nginx if needed"
    echo "DRY_RUN L2: cd $APP_DIR && docker compose --env-file .env.local up -d $ACTIVE_SERVICE backup"
    exit 0
  fi
  log "L2 ACTION: docker compose up -d -> $ACTIVE_SERVICE backup"
  if (cd "$APP_DIR" && docker compose --env-file .env.local up -d "$ACTIVE_SERVICE" backup) 8>&- 9>&- >> "$LOG" 2>&1; then
    record_cool "$L2_FILE"
    if ! csp_ok; then
      log "L2 ACTION: systemctl restart nginx"
      systemctl restart nginx >> "$LOG" 2>&1 || log "L2 nginx restart failed"
    fi
    sleep "$WAIT_L2"
    if probe_ok; then
      log "L2_OK probe green"
      echo 0 > "$FAILS_FILE"
      exit 0
    fi
  else
    log "L2_FAILED compose up"
  fi
fi

# ---- L3: reboot the host (opt-in, strict cooldown) ----
if [ "$ALLOW_REBOOT" = "1" ] && [ "$fails" -ge 3 ] && cool_ok "$L3_FILE" "$L3_WINDOW" "$L3_MAX"; then
  if [ "$DRY_RUN" -eq 1 ]; then
    log "DRY_RUN L3: would reboot host (no state written)"
    echo "DRY_RUN L3: sync && systemctl reboot"
    exit 0
  fi
  if worker_busy; then
    log "SKIP reboot: collection worker busy"
    exit 0
  fi
  log "L3 ACTION: reboot host after $fails failed probes"
  printf '%s fails=%s\n' "$(date -u +%FT%TZ)" "$fails" > "$PENDING"
  record_cool "$L3_FILE"
  sync
  logger -t xianbaoju-self-heal "L3 reboot after $fails failed probes" || true
  systemctl reboot
  exit 0
fi

log "COOLDOWN exhausted (L1/L2), human action required"
exit 0
