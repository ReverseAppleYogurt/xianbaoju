#!/usr/bin/env node
/**
 * 帖文失效**自动**评分（替代人工巡检）。
 *
 * 背景：2026-11-26 调研结论——标题能解析出截止时间的只有 0.28%，后台人工标记速度
 * 远跟不上每日 1 万条新增。因此改为多信号自动打分，达到阈值自动不展示（详情页仍可访问）。
 *
 * 信号与权重（保守，故意留出误判空间）：
 *   expired       expires_at 已过且 confidence=2        +50
 *   comment_dead  评论含失效词：1 条 +20 / 2 条 +35 / ≥3 条 +50
 *   stale         发布已超过 90 天                      +20
 *   no_image      无图且无图集（清理任务残留）           +5
 * 阈值 DEFAULT 50：过期必隐藏；评论需 2 条以上才可能单独触发。
 *
 * 用法：
 *   node scripts/score-post-validity.mjs                     # dry-run
 *   node scripts/score-post-validity.mjs --apply             # 写库（先在线备份）
 *   node scripts/score-post-validity.mjs --apply --threshold 60
 *   node scripts/score-post-validity.mjs --apply --incremental  # 只算未打分/24h 前打分的
 *
 * 安全：不删行、不改 status；只写 invalid_score/reason/checked_at 三列，随时可重算覆盖。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const incremental = argv.includes("--incremental");
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;
const thIdx = argv.indexOf("--threshold");
const threshold = thIdx >= 0 ? Number(argv[thIdx + 1]) || 50 : 50;
const keepIdx = argv.indexOf("--keep-backups");
const keepBackups = keepIdx >= 0 ? Number(argv[keepIdx + 1]) || 2 : 2;
const batchSize = 500;

if (!fs.existsSync(file)) {
  console.error(`[score-validity] 找不到 ${file}（可用 DB_PATH 指定）`);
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

const db = new Database(file);
db.pragma("busy_timeout = 30000");
db.pragma("journal_mode = WAL");

const cols = db
  .prepare("PRAGMA table_info(posts)")
  .all()
  .map((c) => c.name);
if (!cols.includes("invalid_score")) {
  log("[score-validity] posts 缺 invalid_score，请先启动一次应用以执行 v23 迁移");
  db.close();
  flushOut();
  process.exit(2);
}

const pad = (n) => (n < 10 ? `0${n}` : String(n));
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

const now = new Date();
const nowStamp = stamp(now);
const staleCutoff = stamp(new Date(now.getTime() - 90 * 86_400_000));
const DAY = 86_400_000;
const freshCutoff = stamp(new Date(now.getTime() - DAY));

// 失效反馈词：只取明确指向「东西没了/失效」的说法，避免把「过期自动退」这类规则描述算进来
const DEAD_WORDS = [
  "没了",
  "没有了",
  "黄了",
  "无货",
  "失效",
  "领完",
  "下架",
  "凉了",
  "售罄",
  "售完",
];
const deadCond = DEAD_WORDS.map(() => "content LIKE ?").join(" OR ");
const deadRows = db
  .prepare(`SELECT post_id, COUNT(*) n FROM comments WHERE (${deadCond}) GROUP BY post_id`)
  .all(...DEAD_WORDS.map((w) => `%${w}%`));
const deadMap = new Map(deadRows.map((r) => [r.post_id, r.n]));

const where = incremental
  ? "status = 'published' AND (invalid_checked_at = '' OR invalid_checked_at < ?)"
  : "status = 'published'";
const rows = db
  .prepare(
    `SELECT p.id, p.title, p.expires_at, p.expiry_confidence, p.published_at, p.image,
            (SELECT COUNT(*) FROM post_images i WHERE i.post_id = p.id) AS imgs
       FROM posts p WHERE ${where} ORDER BY p.id`
  )
  .all(...(incremental ? [freshCutoff] : []));

log(`[score-validity] mode=${apply ? "APPLY" : "DRY-RUN"} db=${file} threshold=${threshold}`);
log(`  待评分=${rows.length}  评论失效帖=${deadMap.size}`);

if (apply) {
  const bak = `${file}.bak-score-${Date.now()}`;
  await db.backup(bak);
  fs.chmodSync(bak, 0o600);
  log(`  在线备份 -> ${bak}（${(fs.statSync(bak).size / 1024 / 1024).toFixed(1)} MB）`);
  const dir = path.dirname(file);
  const prefix = path.basename(file) + ".bak-score-";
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

const update = db.prepare(
  "UPDATE posts SET invalid_score = ?, invalid_reason = ?, invalid_checked_at = ? WHERE id = ?"
);

let processed = 0;
let over = 0;
let changed = 0;
const dist = {};
const reasons = {};
const samples = [];

const batch = db.transaction((slice) => {
  for (const r of slice) {
    processed++;
    let score = 0;
    const why = [];
    // 1) 高置信已过期
    if (r.expiry_confidence === 2 && r.expires_at && r.expires_at <= nowStamp) {
      score += 50;
      why.push("expired");
    }
    // 2) 评论失效证据
    const deadN = deadMap.get(r.id) ?? 0;
    if (deadN >= 3) {
      score += 50;
      why.push(`comment_dead:${deadN}`);
    } else if (deadN === 2) {
      score += 35;
      why.push("comment_dead:2");
    } else if (deadN === 1) {
      score += 20;
      why.push("comment_dead:1");
    }
    // 3) 帖龄 > 90 天
    if (r.published_at && r.published_at < staleCutoff) {
      score += 20;
      why.push("stale");
    }
    // 4) 无图（清理任务残留）
    if (!r.image && !r.imgs) {
      score += 5;
      why.push("no_image");
    }
    if (score > 100) score = 100;
    const reason = why.join(",");
    if (apply) update.run(score, reason, nowStamp, r.id);
    changed++;
    dist[score] = (dist[score] ?? 0) + 1;
    if (score >= threshold) over++;
    const key = why[0] ?? "clean";
    reasons[key] = (reasons[key] ?? 0) + 1;
    if (samples.length < 12 && score >= threshold) {
      samples.push({ id: r.id, score, reason, title: String(r.title).slice(0, 30) });
    }
  }
});

for (let i = 0; i < rows.length; i += batchSize) {
  batch(rows.slice(i, i + batchSize));
  if ((i / batchSize + 1) % 20 === 0) log(`  进度 ${processed}/${rows.length}`);
}

const total = db.prepare("SELECT COUNT(*) n FROM posts WHERE status='published'").get().n;
const willHide = db
  .prepare("SELECT COUNT(*) n FROM posts WHERE status='published' AND invalid_score >= ?")
  .get(threshold).n;

log("");
log(`  完成：处理=${processed} 变更=${changed} 达到阈值(>=${threshold})=${over}`);
log(`  分数分布=${JSON.stringify(dist)}`);
log(`  首要依据=${JSON.stringify(reasons)}`);
if (samples.length) {
  log("  抽样（达到阈值）：");
  for (const s of samples) log(`    #${s.id} score=${s.score} ${s.reason} ${s.title}`);
}
log(`  线上已发布=${total}，其中将被自动隐藏=${apply ? willHide : over}`);
log(`  ${apply ? "已写库" : "DRY-RUN：未写库，加 --apply 生效"}`);

db.close();
flushOut();
