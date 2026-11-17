#!/usr/bin/env node
/**
 * 备份恢复演练：在线备份 → 复制到临时目标 → integrity_check。
 * 全程使用临时目录，不触碰生产库；输出 JSON，便于落 artifacts。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const src = path.resolve(process.env.DB_PATH || path.join(root, "data", "zhxb.db"));
const result = { ok: false, source: src, integrity: "unknown", bytes: 0 };

if (!fs.existsSync(src)) {
  console.error(JSON.stringify({ ...result, error: "database not found" }));
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-restore-drill-"));
const backupPath = path.join(tmpDir, "drill-backup.db");
const restorePath = path.join(tmpDir, "drill-restored.db");

try {
  const handle = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await handle.backup(backupPath);
  } finally {
    handle.close();
  }

  fs.copyFileSync(backupPath, restorePath);
  const probe = new Database(restorePath, { readonly: true, fileMustExist: true });
  try {
    result.integrity = String(probe.pragma("integrity_check", { simple: true }));
  } finally {
    probe.close();
  }
  result.bytes = fs.statSync(restorePath).size;
  result.ok = result.integrity === "ok";
  console.log(JSON.stringify(result));
  // 不用 process.exit()：在 try/catch 里调用会跳过 finally，temp 目录残留全量 DB 副本（2026-11-17 扫描 H2）
  process.exitCode = result.ok ? 0 : 1;
} catch (err) {
  console.error(JSON.stringify({ ...result, error: String(err) }));
  process.exitCode = 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
