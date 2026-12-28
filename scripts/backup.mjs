#!/usr/bin/env node
/**
 * 数据库备份：把 data/zhxb.db 复制到 data/backups/zhxb-<时间戳>.db
 * 建议用 cron 每天跑一次，并保留最近 7 份。
 */
import fs from "node:fs";
import path from "node:path";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";

// 备份文件（含在线复制进行中的目标与 SQLite 附属文件）必须从创建起就是 0600：
// better-sqlite3 的 online backup 先按进程 umask（默认 022）建出 0644 目标，
// 整库复制（大库可达数十分钟）结束后才 chmod 0600；这个窗口里同机低权用户可读，
// 部署验收 verify-deployment.sh 的「backup files not world/group readable」也会 FAIL。
// 在创建任何文件前把 umask 收到 077，末尾的 chmodSync 仍保留作兜底。
process.umask(0o077);

const root = process.cwd();
// 必须跟随 DB_PATH：容器里是 /app/data/zhxb.db，硬编码会在改库名后「找不到文件」直接退出
const src = process.env.DB_PATH
  ? path.resolve(root, process.env.DB_PATH)
  : path.join(root, "data", "zhxb.db");
// 备份与数据同卷的话磁盘损坏会一起没，生产建议把 BACKUP_DIR 指到另一块盘或挂载
const dir = process.env.BACKUP_DIR
  ? path.resolve(root, process.env.BACKUP_DIR)
  : path.join(root, "data", "backups");

if (!fs.existsSync(src)) {
  console.error(`[backup] 找不到 ${src}，跳过（可用 DB_PATH 指定）`);
  process.exit(1);
}

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
// mkdir 的 mode 只在新建时生效：已存在的目录即使被放宽为 0755 也不会自动收紧，
// 这里显式收回 0700，与 verify-deployment.sh 的「backups dir 700/999」判据对齐。
fs.chmodSync(dir, 0o700);

const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
const dest = path.join(dir, `zhxb-${stamp}.db`);

/**
 * 不能直接 copyFileSync：数据层已切到 WAL，最新写入先在 `-wal` 里，
 * 只复制主库会拿到「落后若干条」的快照甚至不一致的中间状态。
 * better-sqlite3 的 backup() 走 SQLite 在线备份 API，自动包含 WAL 内容且保证一致性。
 */
const handle = new Database(src, { readonly: true, fileMustExist: true });
try {
  await handle.backup(dest);
} finally {
  handle.close();
}

// 备份含用户邮箱、订阅与全量帖子；宿主上默认 0644 等于同机任意用户可读
fs.chmodSync(dest, 0o600);

// opt-in 压缩：仅 BACKUP_COMPRESS=1 时把 .db 压成 .db.gz（流式，不依赖外部 gzip 命令），
// 先写 .gz.tmp 再 rename；失败时清理 tmp 并保留原 .db，避免压缩中断导致备份丢失。
// 未设置时行为完全不变（默认仍产出单份 .db）。
if (process.env.BACKUP_COMPRESS === "1") {
  const gz = `${dest}.gz`;
  const tmp = `${gz}.tmp`;
  try {
    await pipeline(
      fs.createReadStream(dest),
      createGzip(),
      fs.createWriteStream(tmp, { mode: 0o600 })
    );
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, gz);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.rmSync(dest);
}

// 轮转只认合法命名的每日备份（与 scripts/backup-drill.mjs 的 BACKUP_NAME 同口径）：
// scripts/delete-user-data.mjs 会在同目录写 zhxb-user-delete-<uid>-<ts>.db 回滚备份，
// 仅按 .endsWith(".db") 过滤会误删用户的删除回滚点。
// 尾部同时接受 .db 与 .db.gz，历史手工 .gz 与压缩后的新备份一并纳入 7 份轮转。
const BACKUP_NAME = /^zhxb-\d{4}-\d{2}-\d{2}(?:[_-].*)?\.db(?:\.gz)?$/;

const files = fs
  .readdirSync(dir)
  .filter((f) => BACKUP_NAME.test(f))
  .sort()
  .reverse();

for (const old of files.slice(7)) {
  fs.rmSync(path.join(dir, old), { force: true });
}

// 压缩模式已删除临时 .db，日志必须指向实际存在的 .db.gz 产物，避免运维按已删路径找备份
const artifact = process.env.BACKUP_COMPRESS === "1" ? `${dest}.gz` : dest;
console.log(`[backup] 已备份到 ${artifact}（保留最近 7 份）`);
