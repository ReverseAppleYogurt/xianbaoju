#!/usr/bin/env node
/**
 * Automatic cleanup for EXPIRED activities (activities table only).
 *
 *   node scripts/auto-prune-activities.mjs                    # DRY-RUN (default)
 *   node scripts/auto-prune-activities.mjs --apply            # write (cron calls this)
 *   node scripts/auto-prune-activities.mjs --retention-days=0
 *   ACTIVITIES_PRUNE_ENABLED=0 node scripts/auto-prune-activities.mjs --apply
 *
 * Design rules (2026-12-10, user request: 所有上架活动链接到期自动清理):
 *  - All activity rows with a non-empty past end_at are in scope, including rows
 *    that are already unlisted or kept only as history.
 *  - "Expired" means end_at < now - retentionDays; compare FULL timestamps.
 *    RETENTION_DAYS=0 means cutoff=now: the next cron run deletes rows once expired.
 *  - This script only physically deletes expired rows; it never writes the active
 *    flag (/huodong splits live/ended by end_at, see scripts/prune-activities.mjs).
 *  - WAL online backup before delete; safe while web is serving, no stop-web needed.
 *  - Export rows to artifacts/ BEFORE delete; keep last 30 days of exports and
 *    7 days of backups so the cron loop cannot grow disk usage without bound.
 *  - ACTIVITIES_PRUNE_ENABLED=0 is a kill switch used by deploy cron wrapper.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// 与 scripts/backup.mjs 同口径：reader.backup() 会先按进程 umask（默认 022）创建
// 0644 的目标快照，整库复制窗口里同机低权用户可读到用户邮箱。在创建任何文件前
// 把 umask 收到 077，完成后再 chmodSync(0o600) 兜底。
process.umask(0o077);

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const apply = process.argv.includes("--apply");
const retentionArg = process.argv.find((a) => a.startsWith("--retention-days="));
const envRaw = (process.env.ACTIVITIES_PRUNE_RETENTION_DAYS ?? "").trim();
const envDays = envRaw === "" ? NaN : Number(envRaw);
const parsedDays = retentionArg
  ? Number(retentionArg.split("=")[1])
  : Number.isFinite(envDays) && envDays >= 0
    ? envDays
    : 90;
const retentionDays = Math.max(0, Number.isFinite(parsedDays) ? parsedDays : 90);
// Tolerate CRLF / trailing spaces from hand-edited .env.local: without trim,
// "0\r" would silently keep deleting rows despite the documented kill switch.
const enabled = (process.env.ACTIVITIES_PRUNE_ENABLED ?? "1").trim() !== "0";

const pad = (n) => String(n).padStart(2, "0");
// Same site-timezone convention as scripts/prune.mjs / prune-activities.mjs.
const match = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/.exec((process.env.TZ_OFFSET ?? "").trim());
const offsetMin = match
  ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0))
  : 8 * 60;
const shifted = new Date(Date.now() - retentionDays * 86_400_000 + offsetMin * 60_000);
const cutoff = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;

const base = {
  mode: apply ? "apply" : "dry-run",
  enabled,
  db: file,
  retentionDays,
  cutoff,
  timezoneOffsetMinutes: offsetMin,
  scope: "end_at < cutoff (all activity rows)",
};
if (!enabled) {
  console.log(
    JSON.stringify(
      { ...base, skipped: "ACTIVITIES_PRUNE_ENABLED=0", matched: 0, deleted: 0 },
      null,
      2
    )
  );
  process.exit(0);
}
if (!fs.existsSync(file)) {
  console.error(`[auto-prune-activities] DB not found: ${file}`);
  process.exit(1);
}

const db = new Database(file, { readonly: !apply, fileMustExist: true });
db.pragma("busy_timeout = 10000");
// Every row with a non-empty past end_at is in scope; this script never writes the flag.
const where = "end_at IS NOT NULL AND TRIM(end_at) <> '' AND end_at < ?";
const rows = db
  .prepare(`SELECT id, key, title, platform, end_at FROM activities WHERE ${where} ORDER BY id ASC`)
  .all(cutoff);
const totalBefore = db.prepare("SELECT COUNT(*) AS n FROM activities").get().n;
const result = {
  ...base,
  totalBefore,
  matched: rows.length,
  backup: null,
  exportFile: null,
  deleted: 0,
  totalAfter: totalBefore,
};

const keepBackups = 7 * 86_400_000;
const keepExports = 30 * 86_400_000;
const pruneOld = (dir, prefix, ttl) => {
  const nowMs = Date.now();
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix)) continue;
    const stat = fs.statSync(path.join(dir, name));
    if (nowMs - stat.mtimeMs > ttl) {
      fs.rmSync(path.join(dir, name), { force: true });
      removed++;
    }
  }
  return removed;
};

if (apply && rows.length > 0) {
  const backup = `${file}.bak-activities-auto-${Date.now()}`;
  const reader = new Database(file, { readonly: true, fileMustExist: true });
  try {
    await reader.backup(backup);
    fs.chmodSync(backup, 0o600);
  } finally {
    reader.close();
  }
  result.backup = backup;
  result.oldBackupsRemoved = pruneOld(
    path.dirname(file),
    `${path.basename(file)}.bak-activities-auto-`,
    keepBackups
  );
}

// dry-run is strictly read-only: no artifacts dir, no export, no old-file removal.
if (apply) {
  const artDir = path.join(root, "artifacts");
  fs.mkdirSync(artDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  result.exportFile = path.join(artDir, `activities-prune-auto-${stamp}.json`);
  fs.writeFileSync(result.exportFile, JSON.stringify({ ...base, rows }, null, 2), "utf8");
  result.oldExportsRemoved = pruneOld(artDir, "activities-prune-auto-", keepExports);
}

if (apply && rows.length > 0) {
  const del = db.prepare(`DELETE FROM activities WHERE ${where}`);
  result.deleted = del.run(cutoff).changes;
  result.totalAfter = db.prepare("SELECT COUNT(*) AS n FROM activities").get().n;
}

db.close();
console.log(JSON.stringify(result, null, 2));
