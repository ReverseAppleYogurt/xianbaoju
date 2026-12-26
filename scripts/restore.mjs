#!/usr/bin/env node
/**
 * 从在线备份恢复数据库。
 *
 * 安全约束：
 * - 先对备份做 PRAGMA integrity_check，坏备份直接拒绝；
 * - 目标存在 -wal / -shm 时拒绝（说明有进程在用，必须先停服）；
 * - 目标已存在必须显式 --force；
 * - 先复制到临时文件再 rename，避免半截文件覆盖生产库。
 *
 * 用法：node scripts/restore.mjs --from data/backups/zhxb-xxx.db [--to data/zhxb.db] [--force]
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const from = arg("from");
const to = arg("to") || path.resolve(process.env.DB_PATH || "data/zhxb.db");
const force = args.includes("--force");

if (!from) {
  console.error("用法: node scripts/restore.mjs --from <备份.db> [--to <目标.db>] [--force]");
  process.exit(2);
}
if (!fs.existsSync(from)) {
  console.error(`[restore] 备份不存在: ${from}`);
  process.exit(1);
}
if (fs.existsSync(`${to}-wal`) || fs.existsSync(`${to}-shm`)) {
  console.error("[restore] 目标库存在 WAL/SHM，请先停服再恢复");
  process.exit(1);
}
if (fs.existsSync(to) && !force) {
  console.error("[restore] 目标已存在；确认覆盖请加 --force");
  process.exit(1);
}

const probe = new Database(from, { readonly: true, fileMustExist: true });
let integrity = "unknown";
try {
  integrity = String(probe.pragma("integrity_check", { simple: true }));
} finally {
  probe.close();
}
if (integrity !== "ok") {
  console.error(`[restore] 备份完整性校验失败: ${integrity}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(to), { recursive: true });
const tmp = `${to}.restore-${process.pid}`;
fs.copyFileSync(from, tmp);
try {
  fs.chmodSync(tmp, 0o600);
} catch {
  /* Windows 上可能无效，不阻断 */
}
try {
  // Windows 上 renameSync 不允许覆盖已存在目标；--force 时先删目标再 rename
  if (force && fs.existsSync(to)) fs.rmSync(to, { force: true });
  fs.renameSync(tmp, to);
} finally {
  // 中途失败（含 rename 报错）时清理临时文件，避免遗留半截库
  fs.rmSync(tmp, { force: true });
}
console.log(`[restore] 已恢复 ${from} -> ${to}（integrity_check=ok）`);
