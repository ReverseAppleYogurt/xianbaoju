#!/usr/bin/env node
/**
 * 存量帖价格可信度回填（2026-11-25）。
 *
 * 用途：v19 只给了新入库帖打标的能力，存量 11 万条需要单独回填。
 * 规则与入库共用 src/lib/post-price.ts 的 `flagForPrice()`，不在脚本里复制一份。
 *
 *   node --experimental-strip-types scripts/backfill-price-flag.mjs              # dry-run（默认）
 *   node --experimental-strip-types scripts/backfill-price-flag.mjs --apply      # 写库
 *   node --experimental-strip-types scripts/backfill-price-flag.mjs --apply --limit 500 --from-id 1
 *   node --experimental-strip-types scripts/backfill-price-flag.mjs --dry-run --out-dir artifacts/test
 *
 * 安全约定（来自 docs/BUG经验录.md）：
 * - 没有 --apply 时绝不写库；--dry-run 是默认且不可被环境变量覆盖；
 * - --apply 前用 better-sqlite3 在线备份（含 WAL）；
 * - 备份快照先 process.umask(0o077) 再 chmodSync(0o600)，防止同机低权用户读到用户数据（与
 *   scripts/backup.mjs / auto-prune-activities.mjs 同口径）；
 * - 主连接开 busy_timeout=5000（与 web 共库写批次撞 SQLITE_BUSY 时等待而非报错）；
 *   dry-run 用 readonly 打开（dry-run 绝不写库，readonly 即硬约束）；
 * - 分批事务，避免长事务阻塞采集；
 * - 报告落 artifacts/，第二次运行必须 changed=0（幂等）。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { flagForPrice } from "../src/lib/post-price.ts";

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
  console.error(JSON.stringify({ event: "backfill_price_flag", error: "DB_NOT_FOUND", dbPath }));
  process.exit(1);
}

// dry-run 只读打开（readonly 是硬约束）；--apply 才读写。busy_timeout 兜住与 web 共库的写锁竞争。
const db = new Database(dbPath, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 5000");
const startedAt = new Date().toISOString();

/** 列不存在时不能瞎写；提示先跑迁移 */
const hasColumn = db
  .prepare("SELECT COUNT(*) c FROM pragma_table_info('posts') WHERE name='price_flag'")
  .get().c;
if (hasColumn !== 1) {
  console.error(
    JSON.stringify({
      event: "backfill_price_flag",
      error: "COLUMN_MISSING",
      hint: "请先启动应用执行迁移 v19，或手工 ALTER TABLE posts ADD COLUMN price_flag TEXT NOT NULL DEFAULT ''",
    })
  );
  db.close();
  process.exit(1);
}

const before = db
  .prepare(
    "SELECT COUNT(*) total, SUM(price_flag='high') high, SUM(price_flag='suspect') suspect FROM posts"
  )
  .get();

let backupPath = "";
if (APPLY) {
  // 与 scripts/backup.mjs / auto-prune-activities.mjs 同口径：reader.backup() 按进程 umask
  // （默认 022）会生成 0644 快照，整库复制窗口里同机低权用户可读到数据。先收 umask 到 077，
  // 完成后再 chmodSync(0o600) 兜底。
  process.umask(0o077);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  backupPath = `${dbPath}.bak-price-flag-${stamp}`;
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
    `SELECT id, title, price, price_flag FROM posts
      WHERE id > ? AND (price IS NULL OR price_flag = '')
      ORDER BY id ASC LIMIT ?`
  )
  .all(FROM_ID, LIMIT);

const changedRows = [];
const byFlag = { high: 0, suspect: 0, cleared: 0 };
const update = db.prepare("UPDATE posts SET price_flag = ? WHERE id = ? AND price_flag <> ?");

const runBatch = db.transaction((batch) => {
  for (const { id, next } of batch) update.run(next, id, next);
});

const pending = [];
for (const row of rows) {
  const next = flagForPrice(row.price ?? null, String(row.title ?? ""));
  const current = String(row.price_flag ?? "");
  if (next === current) continue;
  if (next === "high") byFlag.high++;
  else if (next === "suspect") byFlag.suspect++;
  else byFlag.cleared++;
  if (changedRows.length < 20) {
    changedRows.push({
      id: row.id,
      price: row.price,
      from: current,
      to: next,
      title: String(row.title).slice(0, 80),
    });
  }
  pending.push({ id: row.id, next });
  if (pending.length >= 500) {
    if (APPLY) runBatch(pending.splice(0));
    else pending.length = 0;
  }
}
if (APPLY && pending.length) runBatch(pending);

const after = APPLY
  ? db
      .prepare(
        "SELECT COUNT(*) total, SUM(price_flag='high') high, SUM(price_flag='suspect') suspect FROM posts"
      )
      .get()
  : before;

const report = {
  event: "backfill_price_flag",
  mode: APPLY ? "apply" : "dry-run",
  startedAt,
  finishedAt: new Date().toISOString(),
  dbPath,
  backupPath,
  scanned: rows.length,
  changed: changedRows.length === 0 ? 0 : byFlag.high + byFlag.suspect + byFlag.cleared,
  byFlag,
  limit: LIMIT,
  fromId: FROM_ID,
  before: {
    total: Number(before.total || 0),
    high: Number(before.high || 0),
    suspect: Number(before.suspect || 0),
  },
  after: {
    total: Number(after.total || 0),
    high: Number(after.high || 0),
    suspect: Number(after.suspect || 0),
  },
  samples: changedRows,
};

if (fs.existsSync(OUT_DIR) || APPLY) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = report.finishedAt.replace(/[:.]/g, "-");
  const file = path.join(OUT_DIR, `backfill-price-flag-${APPLY ? "apply" : "dry"}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), "utf8");
  report.evidence = file;
}

console.log(JSON.stringify(report));
db.close();
