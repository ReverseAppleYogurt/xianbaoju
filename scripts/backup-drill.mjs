#!/usr/bin/env node
/**
 * 备份恢复演练（只读）：默认选 BACKUP_DIR 里 mtime 最新的 zhxb-YYYY-MM-DD* 备份
 * （排除 pre-fix 等临时快照；体积明显偏小会告警但不判红）。
 *
 *   node scripts/backup-drill.mjs
 *   node scripts/backup-drill.mjs --backup=data/backups/zhxb-xxx.db --out-dir=artifacts
 *   线上：sudo env BACKUP_DIR=/srv/xianbaoju/backups DB_PATH=/srv/xianbaoju/data/zhxb.db \
 *         node scripts/backup-drill.mjs --out-dir=/tmp/xbj-deploy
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
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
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

// 合法备份命名：zhxb-YYYY-MM-DD[_...].db 或 opt-in 压缩的 .db.gz。pre-fix / 临时快照不匹配，按 #45 排除。
const BACKUP_NAME = /^zhxb-\d{4}-\d{2}-\d{2}(?:[_-].*)?\.db(?:\.gz)?$/;

// .db.gz 流式解压到临时目录内的 0600 .db，供 better-sqlite3 与 copyFileSync 使用
async function inflateBackup(gzPath, dir) {
  const dest = path.join(dir, `unpacked-${process.pid}.db`);
  try {
    await pipeline(
      fs.createReadStream(gzPath),
      zlib.createGunzip(),
      fs.createWriteStream(dest, { mode: 0o600, flags: "wx" })
    );
    fs.chmodSync(dest, 0o600);
  } catch (err) {
    fs.rmSync(dest, { force: true });
    throw err;
  }
  return dest;
}

function pickBackup() {
  const explicit = arg("--backup");
  if (explicit) return path.resolve(root, explicit);
  if (!fs.existsSync(backupDir)) return "";
  const candidates = fs
    .readdirSync(backupDir)
    .filter((f) => BACKUP_NAME.test(f))
    .map((f) => {
      const full = path.join(backupDir, f);
      try {
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    // 按 mtime 取最新；mtime 相同则用文件名倒序做确定性 tiebreak（不再只靠名字）。
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full));
  return candidates.length ? candidates[0].full : "";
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
  warnings: [],
};
let tmpDir = "";

try {
  const backupPath = pickBackup();
  report.backupPath = backupPath;
  if (!backupPath || !fs.existsSync(backupPath)) throw new Error("BACKUP_NOT_FOUND");
  report.backupBytes = fs.statSync(backupPath).size;
  if (!report.backupBytes) throw new Error("BACKUP_EMPTY");

  // --backup 显式指定时打印所选文件与体积供审计（#45：默认参数误选旧备份时靠这行定位）
  if (arg("--backup")) {
    console.error(`[backup-drill] explicit backup=${backupPath} bytes=${report.backupBytes}`);
  }
  // 选中备份体积明显小于同目录最大备份时告警（不判红，避免误伤合法的精简备份）。
  // 这条启发式要求同口径比较：.db 与 .db.gz 混排时压缩比会让压缩备份必然小于未压缩备份，
  // 误报无意义且不宜为告警解压全部候选，故仅在候选全为 .db 或全为 .db.gz 时按原始字节比较。
  if (fs.existsSync(backupDir)) {
    const names = fs.readdirSync(backupDir).filter((f) => BACKUP_NAME.test(f));
    const gzCount = names.filter((f) => f.endsWith(".gz")).length;
    if (gzCount === 0 || gzCount === names.length) {
      const sizes = names.map((f) => {
        try {
          return fs.statSync(path.join(backupDir, f)).size;
        } catch {
          return 0;
        }
      });
      const largest = sizes.length ? Math.max(...sizes) : 0;
      if (largest > report.backupBytes * 1.5) {
        const warning = `selected backup ${report.backupBytes} bytes is much smaller than largest ${largest} bytes in ${backupDir}; verify it is the intended backup`;
        report.warnings.push(warning);
        console.error(`[backup-drill] WARN ${warning}`);
      }
    } else {
      // 仅打印可观测审计，不写入 report.warnings：跨格式字节比较会产生压缩比误报
      console.error("[backup-drill] WARN_SIZE_SKIP mixed .db/.db.gz; size heuristic skipped");
    }
  }

  const src = new Database(srcPath, { readonly: true, fileMustExist: true });
  try {
    report.sourceCounts = counts(src);
  } finally {
    src.close();
  }

  // 压缩备份先流式解压到 tmpDir 内的临时 .db；report.backupPath/backupBytes 仍记录原备份文件
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-restore-drill-"));
  const dbPath = backupPath.endsWith(".gz") ? await inflateBackup(backupPath, tmpDir) : backupPath;

  const backup = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    report.integrity = integrity(backup);
    report.backupCounts = counts(backup);
  } finally {
    backup.close();
  }
  if (report.integrity !== "ok") report.errors.push(`backup integrity: ${report.integrity}`);

  // 复制副本再打开：证明备份是可恢复文件，而不是只能被自己读的锁死文件
  const restoredPath = path.join(tmpDir, "restored.db");
  fs.copyFileSync(dbPath, restoredPath);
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
