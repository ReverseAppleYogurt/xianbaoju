/**
 * cjx8 优先去重：清理「与 cjx8.com 帖子高置信重复」的非 cjx8 历史帖。
 *
 * 用法：
 *   node --experimental-strip-types scripts/dedupe-cjx8.mjs                 # 默认只读 dry-run
 *   node --experimental-strip-types scripts/dedupe-cjx8.mjs --apply         # 在线备份后执行
 *   node --experimental-strip-types scripts/dedupe-cjx8.mjs --out artifacts/dedupe-cjx8.json
 *
 * 判据与 src/lib/ingest.ts 完全一致（30 字短标题 + 0.82 三元组 Jaccard +
 * 价格差 <=15% + 标题数字集合交叉），来源只认锚定的 cjx8.com/post/<id>。
 * 只删 published、非置顶、非广告、非后台手建帖；删前在线备份，删时同事务写
 * deleted_fingerprints 止住活跃源删-采-删循环，逐条 TOCTOU 复核 + BUSY 退避。
 */
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  findCjx8DuplicateMatches,
  isCjx8SourceUrl,
  isDeletableNonCjx8Duplicate,
} from "../src/lib/dedupe-cjx8.ts";
import { normalize } from "../src/lib/dedupe.ts";

process.umask(0o077);

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const outIdx = argv.indexOf("--out");
const OUT = outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : "";
const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");

if (!fs.existsSync(DB_PATH)) {
  console.error(`[dedupe-cjx8] 数据库不存在：${DB_PATH}`);
  process.exit(1);
}

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 30000");

const stamp = () => {
  const d = new Date(Date.now() + 8 * 3600_000);
  return d.toISOString().replace("T", " ").slice(0, 19);
};

const keyOf = (title) => normalize(String(title ?? "").slice(0, 30));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 计算待删清单：非 cjx8 帖与 cjx8 帖高置信重复，cjx8 保留 */
function collectCandidates() {
  const rows = db
    .prepare(
      `SELECT id, channel_id, title, price, source_name, source_url, created_at,
              is_pinned, is_ad, fingerprint
       FROM posts WHERE status = 'published'`
    )
    .all();
  const cjx8ByKey = new Map();
  let cjx8Total = 0;
  for (const r of rows) {
    if (!isCjx8SourceUrl(r.source_url)) continue;
    cjx8Total++;
    const k = keyOf(r.title);
    if (!k) continue;
    if (!cjx8ByKey.has(k)) cjx8ByKey.set(k, []);
    cjx8ByKey.get(k).push(r);
  }
  const targets = [];
  for (const r of rows) {
    if (isCjx8SourceUrl(r.source_url)) continue;
    if (!isDeletableNonCjx8Duplicate(r)) continue;
    const k = keyOf(r.title);
    const pool = cjx8ByKey.get(k);
    if (!pool || !pool.length) continue;
    const matches = findCjx8DuplicateMatches({ title: r.title, price: r.price }, pool);
    if (!matches.length) continue;
    targets.push({
      id: r.id,
      channel_id: r.channel_id,
      title: r.title,
      price: r.price,
      source_name: r.source_name,
      source_url: r.source_url,
      created_at: r.created_at,
      fingerprint: r.fingerprint,
      cjx8_id: matches[0].id,
      score: Number(matches[0].score.toFixed(3)),
    });
  }
  return { published: rows.length, cjx8Total, targets };
}

const CHILD_TABLES = [
  "link_clicks",
  "favorites",
  "read_marks",
  "push_logs",
  "post_links",
  "post_images",
  "comment_links",
  "comments",
];

function deleteOne(id, fingerprint) {
  for (const table of CHILD_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE post_id = ?`).run(id);
  }
  // posts_fts_ad AFTER DELETE 触发器会同步清 posts_fts，无需自定义 cjk_tokens
  const changed = db.prepare(`DELETE FROM posts WHERE id = ?`).run(id).changes;
  if (changed !== 1) return false;
  if (fingerprint) {
    db.prepare(
      `INSERT OR IGNORE INTO deleted_fingerprints (fingerprint, reason, deleted_at)
       VALUES (?, 'cjx8-dedupe', ?)`
    ).run(fingerprint, stamp());
  }
  return true;
}

const { published, cjx8Total, targets } = collectCandidates();
const byChannel = {};
for (const t of targets) byChannel[t.channel_id] = (byChannel[t.channel_id] || 0) + 1;

const report = {
  at: new Date().toISOString(),
  mode: APPLY ? "apply" : "dry-run",
  dbPath: DB_PATH,
  published,
  cjx8Total,
  candidates: targets.length,
  byChannel,
  backup: "",
  deleted: 0,
  skipped: 0,
  busyRetries: 0,
  journal: "",
};

if (!APPLY || targets.length === 0) {
  const text = JSON.stringify(report, null, 2) + "\n";
  if (OUT) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, text, "utf8");
  }
  console.log(text);
  console.log("[dedupe-cjx8] 样例（前 8 条）");
  for (const t of targets.slice(0, 8)) {
    console.log(
      `  #${t.id}[${t.source_name}] -> cjx8 #${t.cjx8_id} score=${t.score} ${t.title.slice(0, 50)}`
    );
  }
  db.close();
  process.exit(0);
}

const backup = `${DB_PATH}.bak-cjx8-dedupe-${Date.now()}`;
const reader = new Database(DB_PATH, { readonly: true, fileMustExist: true });
try {
  await reader.backup(backup);
} finally {
  reader.close();
}
fs.chmodSync(backup, 0o600);
report.backup = backup;

const journalDir = OUT ? path.dirname(OUT) : path.dirname(DB_PATH);
fs.mkdirSync(journalDir, { recursive: true });
const journal = `${journalDir}/dedupe-cjx8-journal-${Date.now()}.jsonl`;
report.journal = journal;
const jf = fs.openSync(journal, "a", 0o600);

const recheckStmt = db.prepare(
  `SELECT id, channel_id, title, price, source_name, source_url, created_at,
          is_pinned, is_ad, fingerprint
   FROM posts WHERE id = ? AND status = 'published'`
);
const cjx8Stmt = db.prepare(
  `SELECT id, title, price, source_url FROM posts
   WHERE status = 'published' AND source_url LIKE '%/post/%'`
);
// 每次批次重新加载 cjx8 对照集，避免长事务中 cjx8 帖本身变动
let cjx8Pool = cjx8Stmt.all().filter((r) => isCjx8SourceUrl(r.source_url));

const deleteTx = db.transaction((batch, journalLines) => {
  for (const target of batch) {
    const row = recheckStmt.get(target.id);
    if (!row || !isDeletableNonCjx8Duplicate(row)) continue;
    const key = keyOf(row.title);
    const pool = cjx8Pool.filter((c) => keyOf(c.title) === key);
    const matches = findCjx8DuplicateMatches({ title: row.title, price: row.price }, pool);
    if (!matches.length) continue;
    if (deleteOne(row.id, row.fingerprint)) {
      journalLines.push(JSON.stringify({ ...target, deleted_at: stamp() }) + "\n");
    }
  }
  return journalLines.length;
});

for (let i = 0; i < targets.length; i += 50) {
  const batch = targets.slice(i, i + 50);
  let attempt = 0;
  for (;;) {
    try {
      const lines = [];
      report.deleted += deleteTx(batch, lines);
      for (const line of lines) fs.writeSync(jf, line);
      break;
    } catch (err) {
      if (String(err?.code).includes("SQLITE_BUSY") && attempt < 8) {
        attempt++;
        report.busyRetries++;
        cjx8Pool = cjx8Stmt.all().filter((r) => isCjx8SourceUrl(r.source_url));
        await sleep(150 * 2 ** (attempt - 1));
        continue;
      }
      fs.closeSync(jf);
      db.close();
      throw err;
    }
  }
  cjx8Pool = cjx8Stmt.all().filter((r) => isCjx8SourceUrl(r.source_url));
}
fs.closeSync(jf);

report.skipped = targets.length - report.deleted;
report.postsAfter = db.prepare(`SELECT COUNT(*) AS n FROM posts`).get().n;
report.ftsAfter = db.prepare(`SELECT COUNT(*) AS n FROM posts_fts`).get().n;
report.blacklistAfter = db.prepare(`SELECT COUNT(*) AS n FROM deleted_fingerprints`).get().n;
db.close();

const text = JSON.stringify(report, null, 2) + "\n";
if (OUT) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text, "utf8");
}
console.log(text);
