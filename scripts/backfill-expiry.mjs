#!/usr/bin/env node
/**
 * 回填 posts.expires_at / expiry_confidence（方案 §10.2 v21/v22 配套）。
 *
 * 背景：2026-11-26 线上实测 posts 表**没有** expires_at 列，过期清理机制其实不存在，
 * 只有「无图帖清理」在跑。本脚本把存量帖按 src/lib/post-expiry.ts 的解析规则回填，
 * 使展示端能隐藏高置信过期帖（归档/详情仍可访问，不删行）。
 *
 * 用法（必须带 --experimental-strip-types 运行，以便直接复用 TS 解析器）：
 *   node --experimental-strip-types scripts/backfill-expiry.mjs            # dry-run
 *   node --experimental-strip-types scripts/backfill-expiry.mjs --apply    # 写库（先在线备份）
 *   node --experimental-strip-types scripts/backfill-expiry.mjs --apply --keep-backups 3
 *
 * 安全约束：
 * - 默认 dry-run；--apply 前用 better-sqlite3 在线备份 API 落一致快照（含 WAL），chmod 600。
 * - 只写两列，不删行、不改标题/时间/URL；FTS 不受影响。
 * - 低置信（low）只写 confidence=1 且 expires_at=''，展示端不会隐藏；只有 high 才写时间。
 * - 分批 500 行提交，busy_timeout 容忍采集；重复运行结果稳定（第二遍 changed=0）。
 * - 解析基准取该帖自身 published_at，避免把历史帖的「今晚8点」按今天推算。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;
const keepIdx = argv.indexOf("--keep-backups");
const keepBackups = keepIdx >= 0 ? Number(argv[keepIdx + 1]) || 3 : 3;
const batchSize = 500;

if (!fs.existsSync(file)) {
  console.error(`[backfill-expiry] 找不到 ${file}（可用 DB_PATH 指定）`);
  process.exit(1);
}

const lines = [];
const log = (s) => {
  const line = String(s);
  lines.push(line);
  console.log(line);
};
const flushOut = () => {
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, lines.join("\n") + "\n");
  }
};

let parsePostExpiry;
try {
  ({ parsePostExpiry } = await import(
    pathToFileURL(path.join(root, "src/lib/post-expiry.ts")).href
  ));
} catch (err) {
  log(`[backfill-expiry] 无法加载 TS 解析器：${err?.message ?? err}`);
  log("  需要用 node --experimental-strip-types scripts/backfill-expiry.mjs 运行");
  flushOut();
  process.exit(1);
}

const db = new Database(file);
db.pragma("busy_timeout = 30000");
db.pragma("journal_mode = WAL");

const hasCol = (name) =>
  db
    .prepare("PRAGMA table_info(posts)")
    .all()
    .some((c) => c.name === name);
if (!hasCol("expires_at") || !hasCol("expiry_confidence")) {
  log(
    "[backfill-expiry] posts 缺 expires_at/expiry_confidence，请先启动一次应用以执行 v21/v22 迁移"
  );
  db.close();
  flushOut();
  process.exit(2);
}

// 只处理「还没回填过」或「时间/正文被更新过」的行：以 expiry_confidence=0 且 expires_at='' 为待办，
// 另外把已回填但标题变化的情况交给重扫模式（--rescan）。
const rescan = argv.includes("--rescan");
const total = db.prepare("SELECT COUNT(*) n FROM posts").get().n;
const pendingWhere = rescan
  ? "status = 'published'"
  : "status = 'published' AND expires_at = '' AND expiry_confidence = 0";
const pending = db.prepare(`SELECT COUNT(*) n FROM posts WHERE ${pendingWhere}`).get().n;

log(`[backfill-expiry] mode=${apply ? "APPLY" : "DRY-RUN"} db=${file}`);
log(`  帖子总数=${total}  待处理=${pending}${rescan ? "（--rescan 全量重扫）" : ""}`);

const before = db
  .prepare(
    "SELECT COUNT(*) n FROM posts WHERE status='published' AND expiry_confidence=2 AND expires_at<>''"
  )
  .get().n;
log(
  `  回填前：高置信有截止=${before}  过期占比=${((before / (total || 1)) * 100).toFixed(1)}%（未扣除已到期）`
);

let backupPath = "";
if (apply) {
  const ts = Date.now();
  backupPath = `${file}.bak-expiry-${ts}`;
  const bak = backupPath;
  await db.backup(bak);
  fs.chmodSync(bak, 0o600);
  const size = fs.statSync(bak).size;
  log(`  在线备份 -> ${bak}（${(size / 1024 / 1024).toFixed(1)} MB）`);
  // 轮转旧备份
  const dir = path.dirname(file);
  const prefix = path.basename(file) + ".bak-expiry-";
  const olds = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const f of olds.slice(keepBackups)) {
    fs.rmSync(f, { force: true });
    log(`  轮转删除旧备份 ${path.basename(f)}`);
  }
}

const select = db.prepare(
  `SELECT id, title, content, published_at, expires_at, expiry_confidence
     FROM posts WHERE ${pendingWhere} ORDER BY id`
);
// 值没变就不写也不计 changed：--rescan 与二次运行的幂等断言都靠这里。
const update = db.prepare(
  // 乐观锁：仅当库中仍是读到的旧值才写，避免覆盖并发采集/人工改动；值相同上面已跳过。
  "UPDATE posts SET expires_at = ?, expiry_confidence = ? WHERE id = ? AND expires_at = ? AND expiry_confidence = ?"
);

let processed = 0;
let changed = 0;
let high = 0;
let low = 0;
let failed = 0;
const samples = [];

const runBatch = db.transaction((rows) => {
  for (const row of rows) {
    processed++;
    const base = String(row.published_at || "").replace(" ", "T");
    const at = base ? new Date(base) : new Date();
    const when = Number.isNaN(at.getTime()) ? new Date() : at;
    let r;
    try {
      r = parsePostExpiry({ title: row.title, content: row.content }, when);
    } catch {
      failed++;
      continue;
    }
    const expiresAt = r.confidence === "high" ? r.expiresAt : "";
    const conf = r.confidence === "high" ? 2 : r.confidence === "low" ? 1 : 0;
    if (String(row.expires_at ?? "") === expiresAt && Number(row.expiry_confidence ?? 0) === conf) {
      continue;
    }
    if (r.confidence === "high") high++;
    else if (r.confidence === "low") low++;
    if (apply)
      update.run(
        expiresAt,
        conf,
        row.id,
        String(row.expires_at ?? ""),
        Number(row.expiry_confidence ?? 0)
      );
    changed++;
    if (samples.length < 20 && r.confidence === "high") {
      samples.push({ id: row.id, title: String(row.title).slice(0, 40), expiresAt });
    }
  }
});

const rows = select.all();
for (let i = 0; i < rows.length; i += batchSize) {
  const slice = rows.slice(i, i + batchSize);
  runBatch(slice);
  log(
    `  批次 ${Math.floor(i / batchSize) + 1}: 累计处理 ${processed}/${rows.length}（high=${high} low=${low}）`
  );
}

const after = db
  .prepare(
    "SELECT COUNT(*) n FROM posts WHERE status='published' AND expiry_confidence=2 AND expires_at<>''"
  )
  .get().n;
const expiredNow = db
  .prepare(
    "SELECT COUNT(*) n FROM posts WHERE status='published' AND expiry_confidence=2 AND expires_at<>'' AND expires_at <= ?"
  )
  .get(new Date().toISOString().slice(0, 19).replace("T", " ")).n;

log("");
log(`  完成：处理=${processed} 变更=${changed} high=${high} low=${low} 解析失败=${failed}`);
log(`  回填后：高置信有截止=${after}  其中已过期=${expiredNow}`);
log(`  过期占比=${((expiredNow / (total || 1)) * 100).toFixed(1)}%`);
if (samples.length) {
  log("  抽样（high 置信）：");
  for (const s of samples) log(`    #${s.id} ${s.title} -> ${s.expiresAt}`);
}
log(`  ${apply ? "已写库" : "DRY-RUN：未写库，加 --apply 生效"}`);
log(
  JSON.stringify({
    event: "backfill_expiry",
    mode: apply ? "apply" : "dry-run",
    scanned: rows.length,
    processed,
    changed,
    high,
    low,
    failed,
    backupPath,
    before: Number(before || 0),
    after: Number(after || 0),
    expiredNow: Number(expiredNow || 0),
    samples,
  })
);

db.close();
flushOut();
