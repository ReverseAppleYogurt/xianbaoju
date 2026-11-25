/**
 * 清理历史明细表并压缩数据库文件。
 *
 *   node scripts/prune.mjs          # 默认保留 30 天
 *   node scripts/prune.mjs 7        # 只保留 7 天
 *
 * 注意：会直接改写库文件，**执行前请先停掉 dev/生产进程**，
 * 否则运行中的连接会与这里的写入互相干扰。
 *
 * 为什么需要：link_clicks / source_runs / push_logs / login_codes 只增不减，
 * 而库越大，checkpoint 与 VACUUM 的成本越高、磁盘占用越大。
 *
 * 数据层已迁到 better-sqlite3 + WAL：这里直接用它的 API，
 * 不再走 sql.js 的「读整文件 → export → 写回」（那样会漏掉 WAL 里的最新数据）。
 *
 * 保留期口径统一见 `src/lib/data-retention.ts`（隐私政策与本脚本都引用同一组数值）：
 * - stat_events 明细由 `deploy/stats-cron.sh` 调 `scripts/prune-stat-events.mjs` 按 180 天清理；
 * - stat_daily 是按日聚合的长期趋势数据，不在任何清理脚本里，永久保留；
 * - 本脚本只清 link_clicks / source_runs / push_logs / login_codes 四张明细表（默认 30 天）。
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
// 与 src/lib/format.ts 的站点时区口径一致：容器 TZ 不一定是 Asia/Shanghai，
// 用进程本地 new Date() 会让 cutoff 偏最多一天，进而误删当天记录。
const offsetMatch = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/.exec((process.env.TZ_OFFSET ?? "").trim());
const offsetMin = offsetMatch
  ? (offsetMatch[1] === "-" ? -1 : 1) * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3] ?? 0))
  : 8 * 60; // 默认 Asia/Shanghai = UTC+8
const shifted = new Date(Date.now() - days * 86_400_000 + offsetMin * 60_000);
const cutoff = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} 00:00:00`;
// 用户操作审计保留 180 天（与 RETENTION.userOpLogDays 对齐），不随 30 天明细窗口缩短
const opDays = 180;
const opShifted = new Date(Date.now() - opDays * 86_400_000 + offsetMin * 60_000);
const opCutoff = `${opShifted.getUTCFullYear()}-${pad(opShifted.getUTCMonth() + 1)}-${pad(opShifted.getUTCDate())} 00:00:00`;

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
    login_codes: count("login_codes", "created_at"),
  };

  const del = (table, column) =>
    db.prepare(`DELETE FROM ${table} WHERE ${column} < ?`).run(cutoff).changes;

  del("link_clicks", "created_at");
  del("source_runs", "started_at");
  del("push_logs", "created_at");
  // 已使用的验证码立即清、过期的按窗口清；有效未用的码必须保留，
  // 否则用户刚收到就被删，登录链路会莫名失败。
  const loginCodes = db
    .prepare(`DELETE FROM login_codes WHERE used = 1 OR created_at < ?`)
    .run(cutoff).changes;

  const hasUserOps = Boolean(
    db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='user_ops_log'")
      .get().c
  );
  const userOps = hasUserOps
    ? db.prepare("DELETE FROM user_ops_log WHERE created_at < ?").run(opCutoff).changes
    : 0;

  // VACUUM 重建文件，把删除留下的空洞真正还回去（WAL 下需先 checkpoint）
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");

  const sizeAfter = fs.statSync(file).size;
  console.log(`[prune] 保留 ${days} 天，截止 ${cutoff}`);
  console.log(
    `  link_clicks ${plan.link_clicks} 条 / source_runs ${plan.source_runs} 条 / push_logs ${plan.push_logs} 条 / login_codes ${loginCodes} 条 / user_ops_log ${userOps} 条`
  );
  console.log(
    `  文件 ${(sizeBefore / 1048576).toFixed(2)} MB -> ${(sizeAfter / 1048576).toFixed(2)} MB（备份 ${path.basename(backup)}）`
  );
} finally {
  db.close();
}
