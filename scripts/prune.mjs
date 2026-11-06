/**
 * 清理历史明细表并压缩数据库文件。
 *
 *   node scripts/prune.mjs          # 默认保留 30 天
 *   node scripts/prune.mjs 7        # 只保留 7 天
 *
 * 注意：会直接改写库文件，**执行前请先停掉 dev/生产进程**，
 * 否则运行中的连接会与这里的写入互相干扰。
 *
 * 为什么需要：link_clicks / source_runs / push_logs 只增不减，而库越大，
 * checkpoint 与 VACUUM 的成本越高、磁盘占用越大。
 *
 * 数据层已迁到 better-sqlite3 + WAL：这里直接用它的 API，
 * 不再走 sql.js 的「读整文件 → export → 写回」（那样会漏掉 WAL 里的最新数据）。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const days = Math.max(1, Number(process.argv[2] ?? 30) || 30);

if (!fs.existsSync(file)) {
  console.error(`[prune] 找不到 ${file}（可用 DB_PATH 指定）`);
  process.exit(1);
}

const pad = (n) => String(n).padStart(2, "0");
const d = new Date(Date.now() - days * 86_400_000);
const cutoff = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 00:00:00`;

const sizeBefore = fs.statSync(file).size;

// 先用 SQLite 在线备份 API 做一致性快照（自动包含 WAL 内容）
const backup = `${file}.bak-prune-${Date.now()}`;
const reader = new Database(file, { readonly: true, fileMustExist: true });
try {
  await reader.backup(backup);
} finally {
  reader.close();
}

const db = new Database(file);
try {
  db.pragma("journal_mode = WAL");

  const count = (table, column) =>
    Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} < ?`).get(cutoff).c ?? 0);

  const plan = {
    link_clicks: count("link_clicks", "created_at"),
    source_runs: count("source_runs", "started_at"),
    push_logs: count("push_logs", "created_at"),
  };

  const del = (table, column) =>
    db.prepare(`DELETE FROM ${table} WHERE ${column} < ?`).run(cutoff).changes;

  del("link_clicks", "created_at");
  del("source_runs", "started_at");
  del("push_logs", "created_at");

  // VACUUM 重建文件，把删除留下的空洞真正还回去（WAL 下需先 checkpoint）
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");

  const sizeAfter = fs.statSync(file).size;
  console.log(`[prune] 保留 ${days} 天，截止 ${cutoff}`);
  console.log(
    `  link_clicks ${plan.link_clicks} 条 / source_runs ${plan.source_runs} 条 / push_logs ${plan.push_logs} 条`
  );
  console.log(
    `  文件 ${(sizeBefore / 1048576).toFixed(2)} MB -> ${(sizeAfter / 1048576).toFixed(2)} MB（备份 ${path.basename(backup)}）`
  );
} finally {
  db.close();
}
