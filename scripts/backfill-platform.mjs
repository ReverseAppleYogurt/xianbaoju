#!/usr/bin/env node
/**
 * 存量帖平台回填（网站升级方案 A3 / A5 第三个脚本）。
 *
 * 与真实入库路径共用 src/lib/post-platforms.ts 的 inferPlatform()，不在脚本里复制词表。
 * 只写 posts.platform，不删行、不改标题/时间/URL；默认 dry-run。
 *
 *   node --experimental-strip-types scripts/backfill-platform.mjs
 *   node --experimental-strip-types scripts/backfill-platform.mjs --apply --limit 5000
 *   node --experimental-strip-types scripts/backfill-platform.mjs --dry-run --out-dir artifacts/test
 *
 * 安全约定：--apply 前在线备份；分批事务；只处理 platform=''；二次运行 changed=0。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { inferPlatform } from "../src/lib/post-platforms.ts";
import { registerFtsFunctions } from "../src/lib/fts.ts";
import { SqlJsCompat } from "../src/lib/sqlite-driver.ts";

const root = process.cwd();
const dbPath = path.resolve(root, process.env.DB_PATH || "data/zhxb.db");
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : undefined;
};
const stringValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const LIMIT = Math.max(1, Math.min(100_000, Number(argValue("--limit") || 50_000)));
const FROM_ID = Math.max(0, Number(argValue("--from-id") || 0));
const OUT_DIR = path.resolve(root, stringValue("--out-dir") || "artifacts");

if (!fs.existsSync(dbPath)) {
  console.error(JSON.stringify({ event: "backfill_platform", error: "DB_NOT_FOUND", dbPath }));
  process.exit(1);
}

const db = new Database(dbPath);
db.pragma("busy_timeout = 30000");
// 真实库的 posts_fts_au 触发器调用 cjk_tokens()，不注册会在 --apply 时
// 抛 SqliteError: no such function: cjk_tokens 并回滚整个批次。
registerFtsFunctions(new SqlJsCompat(db));
const startedAt = new Date().toISOString();

const hasColumn = db
  .prepare("SELECT COUNT(*) c FROM pragma_table_info('posts') WHERE name='platform'")
  .get().c;
if (hasColumn !== 1) {
  console.error(
    JSON.stringify({
      event: "backfill_platform",
      error: "COLUMN_MISSING",
      hint: "posts 表缺 platform 列，请先启动应用完成建表/迁移",
    })
  );
  db.close();
  process.exit(2);
}

const statsSql = "SELECT COUNT(*) total, SUM(platform='') empty FROM posts";
const before = db.prepare(statsSql).get();

let backupPath = "";
if (APPLY) {
  const stamp = startedAt.replace(/[:.]/g, "-");
  backupPath = `${dbPath}.bak-platform-${stamp}`;
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await reader.backup(backupPath);
    fs.chmodSync(backupPath, 0o600);
  } finally {
    reader.close();
  }
}

const rows = db
  .prepare(
    `SELECT id, title, content, source_url, platform FROM posts
      WHERE id > ? AND platform = '' ORDER BY id ASC LIMIT ?`
  )
  .all(FROM_ID, LIMIT);

const update = db.prepare("UPDATE posts SET platform = ? WHERE id = ? AND platform = ''");
const runBatch = db.transaction((batch) => {
  for (const { id, next } of batch) update.run(next, id);
});

const samples = [];
const byPlatform = {};
const pending = [];
for (const row of rows) {
  const next = inferPlatform({
    title: row.title,
    description: row.content,
    url: row.source_url,
  });
  if (!next || next === String(row.platform ?? "")) continue;
  byPlatform[next] = (byPlatform[next] ?? 0) + 1;
  if (samples.length < 20) {
    samples.push({
      id: row.id,
      from: String(row.platform ?? ""),
      to: next,
      title: String(row.title ?? "").slice(0, 80),
    });
  }
  pending.push({ id: row.id, next });
  if (pending.length >= 500) {
    if (APPLY) runBatch(pending.splice(0));
    else pending.length = 0;
  }
}
if (APPLY && pending.length) runBatch(pending);

const after = APPLY ? db.prepare(statsSql).get() : before;
const changed = Object.values(byPlatform).reduce((sum, n) => sum + n, 0);
const report = {
  event: "backfill_platform",
  mode: APPLY ? "apply" : "dry-run",
  startedAt,
  finishedAt: new Date().toISOString(),
  dbPath,
  backupPath,
  scanned: rows.length,
  changed,
  byPlatform,
  limit: LIMIT,
  fromId: FROM_ID,
  before: { total: Number(before.total || 0), empty: Number(before.empty || 0) },
  after: { total: Number(after.total || 0), empty: Number(after.empty || 0) },
  samples,
};

if (fs.existsSync(OUT_DIR) || APPLY) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/g, "-");
  const file = path.join(OUT_DIR, `backfill-platform-${APPLY ? "apply" : "dry"}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), "utf8");
  report.evidence = file;
}

console.log(JSON.stringify(report));
db.close();
