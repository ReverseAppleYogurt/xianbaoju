#!/usr/bin/env node
/**
 * Expired activity cleanup (activities table only).
 *
 *   node scripts/prune-activities.mjs                 # DRY-RUN (default)
 *   node scripts/prune-activities.mjs --apply        # write, after online backup
 *   node scripts/prune-activities.mjs --retention-days=90
 *
 * Design rules (independent review 2026-11-14):
 *  - DO NOT touch is_active: /huodong already splits live/ended by end_at,
 *    and setting is_active=0 would also wipe the "ended / archive" section.
 *  - Compare FULL timestamps, not a day-truncated cutoff.
 *  - Physical DELETE removes rows older than the retention window, INCLUDING
 *    their "ended / archive" display. The retention period is a PRODUCT decision:
 *    keep dry-run default, export rows, and let a human approve --apply.
 *  - dry-run does not write the DB, but DOES write an export JSON into artifacts/
 *    (disclosed in docs/INCIDENT-RESPONSE.md).
 *  - --apply requires stopping the web process first (WAL concurrency).
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const apply = process.argv.includes("--apply");
const retentionArg = process.argv.find((a) => a.startsWith("--retention-days="));
const parsedDays = retentionArg ? Number(retentionArg.split("=")[1]) : 90;
const retentionDays = Math.max(1, Number.isFinite(parsedDays) ? parsedDays : 90);

if (!fs.existsSync(file)) {
  console.error(`[activities-prune] DB not found: ${file}`);
  process.exit(1);
}

const pad = (n) => String(n).padStart(2, "0");
// Same site-timezone convention as scripts/prune.mjs, but keep full HH:MM:SS.
const match = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/.exec((process.env.TZ_OFFSET ?? "").trim());
const offsetMin = match
  ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0))
  : 8 * 60;
const shifted = new Date(Date.now() - retentionDays * 86_400_000 + offsetMin * 60_000);
const cutoff = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;

const db = new Database(file, { readonly: !apply, fileMustExist: true });
const where = "end_at IS NOT NULL AND TRIM(end_at) <> '' AND end_at < ?";
const rows = db.prepare(`SELECT * FROM activities WHERE ${where} ORDER BY id ASC`).all(cutoff);
const totalBefore = db.prepare("SELECT COUNT(*) AS n FROM activities").get().n;
const result = {
  mode: apply ? "apply" : "dry-run",
  db: file,
  retentionDays,
  cutoff,
  timezoneOffsetMinutes: offsetMin,
  totalBefore,
  matched: rows.length,
  backup: null,
  exportFile: null,
  deleted: 0,
  totalAfter: totalBefore,
};

if (apply && rows.length > 0) {
  console.error("[activities-prune] --apply 会写库：请先停掉 web/生产进程，避免与 WAL 写入并发");
  const backup = `${file}.bak-activities-${Date.now()}`;
  const reader = new Database(file, { readonly: true, fileMustExist: true });
  try {
    await reader.backup(backup);
  } finally {
    reader.close();
  }
  result.backup = backup;
}

const artDir = path.join(root, "artifacts");
fs.mkdirSync(artDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
result.exportFile = path.join(artDir, `activities-prune-${stamp}.json`);
fs.writeFileSync(result.exportFile, JSON.stringify({ cutoff, rows }, null, 2), "utf8");

if (apply && rows.length > 0) {
  const del = db.prepare(`DELETE FROM activities WHERE ${where}`);
  result.deleted = del.run(cutoff).changes;
  result.totalAfter = db.prepare("SELECT COUNT(*) AS n FROM activities").get().n;
}

db.close();
console.log(JSON.stringify(result, null, 2));
