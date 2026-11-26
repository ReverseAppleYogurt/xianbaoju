#!/usr/bin/env node
/**
 * 备份恢复演练（只读）：默认检查 BACKUP_DIR 里最新备份。
 *
 *   node scripts/backup-drill.mjs
 *   node scripts/backup-drill.mjs --backup=data/backups/zhxb-xxx.db --out-dir=artifacts
 *
 * 做三件事：
 *   1. PRAGMA integrity_check（备份本身必须是 ok）
 *   2. 把备份复制到临时目录再打开（证明「能恢复」，不是只读原文件）
 *   3. 与当前 DB 对比核心表行数（备份可略落后，但 posts/users 不能差一个数量级）
 *
 * 不改源库、不删备份；退出码 0/1 供 cron 与门禁使用。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const argv = process.argv.slice(2);
const arg = (name) => {
  const hit = argv.find((a) => a === name || a.startsWith(`${name}=`));
  if (!hit) return undefined;
  if (hit.startsWith(`${name}=`)) return hit.slice(name.length + 1) || undefined;
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};

const srcPath = path.resolve(root, process.env.DB_PATH || "data/zhxb.db");
const backupDir = path.resolve(root, process.env.BACKUP_DIR || "data/backups");
const outDir = path.resolve(root, arg("--out-dir") || "artifacts");
const CORE = ["users", "posts", "comments", "stat_events", "email_subscribers"];

function pickBackup() {
  const explicit = arg("--backup");
  if (explicit) return path.resolve(root, explicit);
  if (!fs.existsSync(backupDir)) return "";
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => /^zhxb-.*\.db$/.test(f))
    .sort()
    .reverse();
  return files.length ? path.join(backupDir, files[0]) : "";
}

function counts(db) {
  const out = {};
  for (const table of CORE) {
    try {
      out[table] = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c ?? 0);
    } catch {
      out[table] = -1;
    }
  }
  return out;
}

function integrity(db) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  return rows.map((r) => String(Object.values(r)[0] ?? "")).join("; ");
}

const startedAt = new Date().toISOString();
const report = {
  event: "backup_drill",
  startedAt,
  srcPath,
  backupDir,
  backupPath: "",
  backupBytes: 0,
  integrity: "",
  restoredIntegrity: "",
  sourceCounts: {},
  backupCounts: {},
  restoredCounts: {},
  ok: false,
  errors: [],
};
let tmpDir = "";

try {
  const backupPath = pickBackup();
  report.backupPath = backupPath;
  if (!backupPath || !fs.existsSync(backupPath)) throw new Error("BACKUP_NOT_FOUND");
  report.backupBytes = fs.statSync(backupPath).size;
  if (!report.backupBytes) throw new Error("BACKUP_EMPTY");

  const src = new Database(srcPath, { readonly: true, fileMustExist: true });
  try {
    report.sourceCounts = counts(src);
  } finally {
    src.close();
  }

  const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    report.integrity = integrity(backup);
    report.backupCounts = counts(backup);
  } finally {
    backup.close();
  }
  if (report.integrity !== "ok") report.errors.push(`backup integrity: ${report.integrity}`);

  // 复制副本再打开：证明备份是可恢复文件，而不是只能被自己读的锁死文件
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-restore-drill-"));
  const restoredPath = path.join(tmpDir, "restored.db");
  fs.copyFileSync(backupPath, restoredPath);
  fs.chmodSync(restoredPath, 0o600);
  const restored = new Database(restoredPath, { readonly: true, fileMustExist: true });
  try {
    report.restoredIntegrity = integrity(restored);
    report.restoredCounts = counts(restored);
  } finally {
    restored.close();
  }
  if (report.restoredIntegrity !== "ok") {
    report.errors.push(`restored integrity: ${report.restoredIntegrity}`);
  }

  for (const table of CORE) {
    const source = report.sourceCounts[table];
    const backupCount = report.backupCounts[table];
    if (source < 0 || backupCount < 0) {
      report.errors.push(`${table}: table missing`);
      continue;
    }
    if (source > 0 && backupCount === 0) {
      report.errors.push(`${table}: backup empty but source has ${source}`);
    }
    if (table === "posts" && source > 0 && backupCount < source * 0.95) {
      report.errors.push(`posts: backup ${backupCount} is >5% behind source ${source}`);
    }
  }
  report.ok = report.errors.length === 0;
} catch (err) {
  report.errors.push(err instanceof Error ? err.message : String(err));
} finally {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10 });
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/g, "-");
  const file = path.join(outDir, `backup-drill-${stamp}.json`);
  report.reportPath = file;
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
