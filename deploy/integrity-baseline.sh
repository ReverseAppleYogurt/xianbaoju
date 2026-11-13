#!/usr/bin/env bash
# File integrity baseline for the production tree.
#
#   init   : create a trusted baseline. Run ONLY right after a trusted deploy.
#   check  : default. READ-ONLY report; never deletes or modifies the app tree.
#
# A missing / unreadable baseline is a FAILURE, not a pass (no silent green).
# Baseline lives in STATE_DIR (root-owned, outside APP_DIR) so tampering with the
# app tree cannot silently rewrite the trust anchor.
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xianbaoju}"
STATE_DIR="${STATE_DIR:-/var/lib/xianbaoju}"
BASELINE="$STATE_DIR/integrity.baseline"
NGINX_BASELINE="$STATE_DIR/nginx.baseline"
NGINX_CONF="${NGINX_CONF:-/etc/nginx/sites-available/xianbaoju}"
MODE="${1:-check}"

mkdir -p "$STATE_DIR"

list_files() {
  find "$APP_DIR" -type f \( \
      -path "$APP_DIR/src/*" -o \
      -path "$APP_DIR/scripts/*" -o \
      -path "$APP_DIR/deploy/*" -o \
      -path "$APP_DIR/public/*" -o \
      -path "$APP_DIR/next.config.ts" -o \
      -path "$APP_DIR/docker-compose.yml" -o \
      -path "$APP_DIR/Dockerfile" -o \
      -path "$APP_DIR/docker-entrypoint.sh" -o \
      -path "$APP_DIR/.dockerignore" -o \
      -path "$APP_DIR/tsconfig.json" -o \
      -path "$APP_DIR/package.json" -o \
      -path "$APP_DIR/package-lock.json" \) \
    ! -path "$APP_DIR/deploy/.env.production" \
    ! -name 'tunnel-url.txt' \
    ! -name '*.log' \
    ! -path "*/.next/*" \
    ! -path "*/node_modules/*" \
    ! -path "*/.deploy-backup/*" \
    ! -path "*/artifacts/*" \
    ! -path "*/data/*" \
    ! -path "*/backups/*" \
    -print0 | sort -z
}

hash_current() {
  list_files | xargs -0 -r sha256sum
}

if [ "$MODE" = "init" ]; then
  if [ ! -f "$NGINX_CONF" ]; then
    echo "FAIL nginx config missing: $NGINX_CONF (refusing to create a partial baseline)"
    exit 1
  fi
  if ! hash_current > "$BASELINE.tmp"; then
    echo "FAIL could not compute file hashes"
    rm -f "$BASELINE.tmp"
    exit 1
  fi
  mv "$BASELINE.tmp" "$BASELINE"
  chmod 600 "$BASELINE"
  sha256sum "$NGINX_CONF" > "$NGINX_BASELINE"
  chmod 600 "$NGINX_BASELINE"
  echo "BASELINE_INIT_OK files=$(wc -l < "$BASELINE") path=$BASELINE"
  exit 0
fi

if [ "$MODE" != "check" ]; then
  echo "usage: $0 [init|check]"
  exit 2
fi

if [ ! -s "$BASELINE" ]; then
  echo "FAIL no integrity baseline: run '$0 init' right after a trusted deploy"
  exit 1
fi

fail=0
tmp=$(mktemp)
basep=$(mktemp)
curp=$(mktemp)
trap 'rm -f "$tmp" "$basep" "$curp"' EXIT

if ! hash_current > "$tmp"; then
  echo "FAIL could not compute current file hashes"
  exit 1
fi

verify_rc=0
verify_out=$(sha256sum -c "$BASELINE" 2>&1) || verify_rc=$?
if [ "$verify_rc" -ne 0 ] || printf '%s' "$verify_out" | grep -qi 'improperly formatted'; then
  echo "FAIL baseline unreadable or malformed (rc=$verify_rc)"
  printf '%s\n' "$verify_out" | tail -5
  fail=1
fi
changed=$(printf '%s\n' "$verify_out" | grep -v ': OK$' || true)

cut -d' ' -f3- "$BASELINE" | LC_ALL=C sort > "$basep"
cut -d' ' -f3- "$tmp" | LC_ALL=C sort > "$curp"
added=$(comm -13 "$basep" "$curp" || true)

if [ -n "$changed" ]; then
  echo "MODIFIED_OR_MISSING:"
  printf '%s\n' "$changed"
  fail=1
fi
if [ -n "$added" ]; then
  echo "BASELINE_EXTRA_FILES (review, not deleted):"
  printf '%s\n' "$added"
  fail=1
fi

if [ -f "$NGINX_BASELINE" ] && [ -f "$NGINX_CONF" ]; then
  ngx=$(sha256sum -c "$NGINX_BASELINE" 2>&1 | grep -v ': OK$' || true)
  if [ -n "$ngx" ]; then echo "NGINX_CONFIG_CHANGED (certbot renewal also changes it):"; printf '%s\n' "$ngx"; fail=1; fi
else
  echo "FAIL nginx baseline or running config missing (run init after a trusted deploy)"
  fail=1
fi

if command -v python3 >/dev/null 2>&1 && [ -f "$APP_DIR/data/zhxb.db" ]; then
  db=$(python3 -c 'import sqlite3,sys;c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True);print(c.execute("pragma integrity_check").fetchone()[0])' "$APP_DIR/data/zhxb.db" 2>/dev/null || echo unavailable)
  echo "DB_INTEGRITY=$db"
  [ "$db" = "ok" ] || fail=1
else
  echo "FAIL DB integrity check unavailable (python3 or data/zhxb.db missing)"
  fail=1
fi

if [ "$fail" -eq 0 ]; then echo "RESULT: PASS"; else echo "RESULT: FAIL (review differences, do not auto-delete)"; fi
exit "$fail"
