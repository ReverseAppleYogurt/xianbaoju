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
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";

const args = process.argv.slice(2);
const arg = (name) => {
  const flag = `--${name}`;
  const hit = args.find((a) => a === flag || a.startsWith(`${flag}=`));
  if (!hit) return undefined;
  if (hit.startsWith(`${flag}=`)) return hit.slice(flag.length + 1) || undefined;
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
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

let unpackDir = "";
const cleanupUnpack = () => {
  if (unpackDir) {
    fs.rmSync(unpackDir, { recursive: true, force: true, maxRetries: 10 });
    unpackDir = "";
  }
};

try {
  let fromFile = from;
  if (from.endsWith(".gz")) {
    // 压缩备份先流式解压到 0600 临时 .db，再用于完整性校验与复制
    unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-restore-unpack-"));
    const unpacked = path.join(unpackDir, "backup.db");
    await pipeline(
      fs.createReadStream(from),
      zlib.createGunzip(),
      fs.createWriteStream(unpacked, { mode: 0o600, flags: "wx" })
    );
    fs.chmodSync(unpacked, 0o600);
    fromFile = unpacked;
  }

  const probe = new Database(fromFile, { readonly: true, fileMustExist: true });
  let integrity = "unknown";
  try {
    integrity = String(probe.pragma("integrity_check", { simple: true }));
  } finally {
    probe.close();
  }
  if (integrity !== "ok") {
    console.error(`[restore] 备份完整性校验失败: ${integrity}`);
    cleanupUnpack();
    process.exitCode = 1;
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const tmp = `${to}.restore-${process.pid}`;
    fs.copyFileSync(fromFile, tmp);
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
      cleanupUnpack();
    }
    console.log(`[restore] 已恢复 ${from} -> ${to}（integrity_check=ok）`);
  }
} catch (err) {
  cleanupUnpack();
  throw err;
}
