#!/usr/bin/env node
/**
 * 图形/算术验证码票据定时清理（U2 C6）。
 *
 *   node scripts/prune-captchas.mjs              # dry-run（默认）
 *   node scripts/prune-captchas.mjs --apply      # 写库
 *   node scripts/prune-captchas.mjs --out-dir artifacts/test
 *
 * 规则：DELETE FROM captchas WHERE used = 1 OR expires_at < now-1h。
 * 应用侧 insertCaptcha 只清「已用或有流量时刚过期」的行；本脚本是每日兜底，
 * 额外清「过期超过 1 小时但未用」的残留，无流量期也能收敛表体积。
 *
 * 约定：DB_PATH 跟随 scripts/backup.mjs / prune.mjs；dry-run 只读；
 * --apply 前用 better-sqlite3 backup() 做在线快照（含 WAL），报告写 artifacts/。
 * 报告不含 code 明文，只记数量与少量 id。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");

function argValue(name) {
  const hit = argv.find((a) => a === name || a.startsWith(`${name}=`));
  if (!hit) return undefined;
  if (hit.startsWith(`${name}=`)) return hit.slice(name.length + 1) || undefined;
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

const dbPath = path.resolve(root, process.env.DB_PATH || "data/zhxb.db");
const outDir = path.resolve(root, argValue("--out-dir") || "artifacts");

// 与 src/lib/format.ts 的 stampMinutesAgo 同口径：库里是站点时区裸字符串。
// cron 通常只给 TZ_OFFSET；也兼容 SITE_TZ 的偏移写法与 IANA 名称。
const pad = (n) => String(n).padStart(2, "0");
const OFFSET_RE = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/;
const formatterCache = new Map();

function parseOffset(raw) {
  const m = OFFSET_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3] ?? "0");
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 14 || minutes > 59) {
    return null;
  }
  return (m[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function fixedOffsetMinutes() {
  const fromOffset = parseOffset(process.env.TZ_OFFSET);
  if (fromOffset !== null) return fromOffset;
  const zone = String(process.env.SITE_TZ ?? "").trim();
  if (zone && !/^[A-Za-z]/.test(zone)) return parseOffset(zone);
  return null;
}

function siteParts(ms) {
  const offset = fixedOffsetMinutes();
  if (offset !== null) {
    const d = new Date(ms + offset * 60_000);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  const zone = String(process.env.SITE_TZ ?? "").trim() || "Asia/Shanghai";
  let fmt = formatterCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(zone, fmt);
  }
  const parts = fmt.formatToParts(new Date(ms));
  const pick = (type) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  const hour = pick("hour");
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: Number.isFinite(hour) ? hour % 24 : 0,
    minute: pick("minute"),
    second: pick("second"),
  };
}

function stampAt(ms) {
  const p = siteParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

const startedAt = new Date();
const cutoff = stampAt(startedAt.getTime() - 60 * 60_000);
const now = stampAt(startedAt.getTime());

let db;
try {
  if (!fs.existsSync(dbPath)) {
    throw Object.assign(new Error("DB_NOT_FOUND"), { hint: "可用 DB_PATH 指定库路径" });
  }
  db = new Database(dbPath, { readonly: !APPLY, fileMustExist: true });
  db.pragma("busy_timeout = 10000");

  const hasTable = db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='captchas'")
    .get().c;
  if (!hasTable) {
    throw Object.assign(new Error("TABLE_MISSING"), { hint: "请先启动应用执行建表迁移" });
  }

  const where = "used = 1 OR expires_at < ?";
  const counts = () =>
    db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(used = 1), 0) AS usedRows,
                COALESCE(SUM(used = 0 AND expires_at < ?), 0) AS expiredUnused
           FROM captchas`
      )
      .get(cutoff);
  const count = (sql, params = []) => Number(db.prepare(sql).get(...params).c ?? 0);

  const beforeRaw = counts();
  const before = {
    total: Number(beforeRaw.total ?? 0),
    used: Number(beforeRaw.usedRows ?? 0),
    expiredUnused: Number(beforeRaw.expiredUnused ?? 0),
  };
  const matched = count(`SELECT COUNT(*) AS c FROM captchas WHERE ${where}`, [cutoff]);
  const sampleIds = db
    .prepare(`SELECT id FROM captchas WHERE ${where} ORDER BY expires_at ASC LIMIT 20`)
    .all(cutoff)
    .map((row) => row.id);

  let backupPath = "";
  if (APPLY) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${dbPath}.bak-captchas-${stamp}`;
    const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      await reader.backup(backupPath);
    } finally {
      reader.close();
    }
    fs.chmodSync(backupPath, 0o600);
  }

  let deleted = 0;
  if (APPLY && matched > 0) {
    deleted = Number(db.prepare(`DELETE FROM captchas WHERE ${where}`).run(cutoff).changes ?? 0);
  }

  const afterRaw = counts();
  const after = {
    total: Number(afterRaw.total ?? 0),
    used: Number(afterRaw.usedRows ?? 0),
    expiredUnused: Number(afterRaw.expiredUnused ?? 0),
  };

  const report = {
    event: "prune_captchas",
    mode: APPLY ? "apply" : "dry-run",
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    dbPath,
    outDir,
    now,
    cutoff,
    scope: "used = 1 OR expires_at < cutoff",
    before,
    matched,
    changed: APPLY ? deleted : matched,
    deleted,
    sampleIds,
    backupPath,
    after,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/g, "-");
  const reportPath = path.join(outDir, `captcha-prune-${report.mode}-${stamp}.json`);
  report.reportPath = reportPath;
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.log(JSON.stringify(report));
} catch (err) {
  console.error(
    JSON.stringify({
      event: "prune_captchas",
      error: err?.code ?? String(err?.message ?? err),
      hint: err?.hint ?? "",
      dbPath,
    })
  );
  process.exitCode = 1;
} finally {
  db?.close();
}
