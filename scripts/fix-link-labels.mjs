/**
 * 重算 post_links.label（历史脏文案修复）。默认 dry-run，只读库。
 *
 * 背景：早期 label 是 `${platform}直达链接` 硬拼，导致 9473 行「京东直达链接」
 * 实际指向 cjx8.com / news.ixbk.net / smzdm.com 这类聚合站页面（文案欺诈 + 点击统计失真）。
 * 现在 ingest 与后台建帖都走 src/lib/shop-link.ts 的 linkLabel()，本脚本用同一函数重算存量。
 *
 * 用法：
 *   node --experimental-strip-types scripts/fix-link-labels.mjs
 *   node --experimental-strip-types scripts/fix-link-labels.mjs --limit 100
 *   node --experimental-strip-types scripts/fix-link-labels.mjs --apply
 *
 * 只改 provider 为空的行：转链行（provider 非空）的「去京东购买」是 affiliate.ts 的文案，
 * 重算成「京东直达链接」会让 affiliate-report.mjs 的老库兜底分支认不出已转链。
 */
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { linkLabel } from "../src/lib/shop-link.ts";

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const limitAt = argv.indexOf("--limit");
const LIMIT = limitAt >= 0 && argv[limitAt + 1] ? Math.max(1, Number(argv[limitAt + 1]) || 0) : 0;
const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");

if (!fs.existsSync(DB_PATH)) {
  console.error(`库不存在：${DB_PATH}`);
  process.exit(2);
}

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 5000");

// 老库（应启动前、ensureColumn 还没跑过）没有 provider 列：直接拒跑，
// 否则 SELECT 会抛 no such column，且无法区分「已转链行」（不能改文案）。
const linkColumns = db
  .prepare("PRAGMA table_info(post_links)")
  .all()
  .map((c) => c.name);
if (!linkColumns.includes("provider")) {
  console.error(
    "库里没有 post_links.provider 列：请先启动一次应用（npm run dev:restart）自动补列，再跑本脚本。"
  );
  db.close();
  process.exit(2);
}

const rows = db
  .prepare(
    `SELECT pl.id, pl.post_id, pl.target_url, pl.label, COALESCE(p.platform, '') AS platform
       FROM post_links pl
       LEFT JOIN posts p ON p.id = pl.post_id
      WHERE COALESCE(pl.provider, '') = ''`
  )
  .all();

const changes = [];
for (const row of rows) {
  if (!row.target_url) continue;
  const next = linkLabel(row.platform, row.target_url);
  if (next === row.label) continue;
  changes.push({
    id: row.id,
    postId: row.post_id,
    before: row.label,
    after: next,
    target: row.target_url,
  });
  if (LIMIT && changes.length >= LIMIT) break;
}

console.log(`模式=${APPLY ? "APPLY" : "dry-run"}  库=${DB_PATH}`);
console.log(`provider 为空的链接行 ${rows.length} 条，其中文案需要重算 ${changes.length} 条`);
for (const c of changes.slice(0, 10)) {
  console.log(
    `  #${c.id} post=${c.postId} 「${c.before}」→「${c.after}」 ${c.target.slice(0, 70)}`
  );
}
if (changes.length > 10) console.log(`  ...（另有 ${changes.length - 10} 条）`);

if (!APPLY) {
  console.log("dry-run，未写库。确认无误后加 --apply。");
  db.close();
  process.exit(0);
}

const backupDir = path.join("data", "backups");
fs.mkdirSync(backupDir, { recursive: true });
const backupFile = path.join(backupDir, `link-labels-${Date.now()}.jsonl`);

const update = db.prepare(`UPDATE post_links SET label = ? WHERE id = ?`);
let written = 0;
const tx = db.transaction((list) => {
  for (const c of list) {
    fs.appendFileSync(
      backupFile,
      `${JSON.stringify({ id: c.id, before: c.before, after: c.after, target: c.target })}\n`,
      "utf8"
    );
    update.run(c.after, c.id);
    written += 1;
  }
});
tx(changes);

console.log(`已更新 ${written} 行，改动前值备份：${backupFile}`);
db.close();
