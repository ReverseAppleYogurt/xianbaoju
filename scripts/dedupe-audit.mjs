/**
 * 跨源重复线报巡检（只读，不写库、不删帖）。
 *
 * 与入库期去重（src/lib/dedupe.ts 的 findDuplicate）不同：这里扫的是「已经入库的
 * published 帖」，用同一套三元组 Jaccard + 价格/数字闸门，找出跨源同款待人工复核，
 * 避免把不同价/不同规格误判成重复。只产出清单，绝不自动撤下或合并。
 *
 * 用法：
 *   node --experimental-strip-types scripts/dedupe-audit.mjs
 *   node --experimental-strip-types scripts/dedupe-audit.mjs --out artifacts/dedupe-audit.json
 *   node --experimental-strip-types scripts/dedupe-audit.mjs --threshold 0.9 --limit 3000
 *
 * 退出码：0=扫完（即便有疑似重复，也只是报告）；1=参数/数据库错误。
 */
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { similarity } from "../src/lib/dedupe.ts";

const argv = process.argv.slice(2);
const valueOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const THRESHOLD = Math.min(1, Math.max(0.5, Number(valueOf("--threshold", "0.82")) || 0.82));
// 默认 1500 条：Jaccard 两两比是 O(n²)，1500 约 110 万次比较、秒级完成；
// 需要更广覆盖时显式 --limit 4000（约 800 万次，分钟级），避免默认把脚本跑成卡死。
const LIMIT = Math.min(20000, Math.max(50, Number(valueOf("--limit", "1500")) || 1500));
const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");
const OUT = valueOf("--out", "");

if (!fs.existsSync(DB_PATH)) {
  console.error(`[dedupe-audit] 数据库不存在：${DB_PATH}`);
  process.exit(1);
}

const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
const rows = db
  .prepare(
    `SELECT id, title, price, source_name, published_at
     FROM posts
     WHERE status = 'published' AND title <> ''
     ORDER BY published_at DESC, id DESC
     LIMIT ?`
  )
  .all(LIMIT);
db.close();

const NUM_RE = /\d+(?:\.\d+)?/g;
const nums = (text) => new Set([...String(text).matchAll(NUM_RE)].map((m) => m[0]));
const priceOf = (row) => (row.price == null ? null : Number(row.price));

/** 与 findDuplicate 同口径：先价格闸门、再数字集不相交跳过，最后 Jaccard */
const candidate = (a, b) => {
  const pa = priceOf(a);
  const pb = priceOf(b);
  if (pa != null && pb != null) {
    const diff = Math.abs(pa - pb) / Math.max(pa, pb);
    if (diff > 0.15) return 0;
  }
  const na = nums(a.title);
  const nb = nums(b.title);
  if (na.size && nb.size && ![...na].some((n) => nb.has(n))) return 0;
  return similarity(a.title, b.title);
};

const pairs = [];
for (let i = 0; i < rows.length; i++) {
  for (let j = i + 1; j < rows.length; j++) {
    const score = candidate(rows[i], rows[j]);
    if (score >= THRESHOLD) {
      pairs.push({
        score: Number(score.toFixed(3)),
        a: {
          id: rows[i].id,
          title: rows[i].title,
          price: priceOf(rows[i]),
          source: rows[i].source_name,
          publishedAt: rows[i].published_at,
        },
        b: {
          id: rows[j].id,
          title: rows[j].title,
          price: priceOf(rows[j]),
          source: rows[j].source_name,
          publishedAt: rows[j].published_at,
        },
        crossSource: rows[i].source_name !== rows[j].source_name,
      });
    }
  }
}
pairs.sort((a, b) => b.score - a.score);

const result = {
  generatedAt: new Date().toISOString(),
  dbPath: DB_PATH,
  scanned: rows.length,
  threshold: THRESHOLD,
  suspicious: pairs.length,
  crossSource: pairs.filter((p) => p.crossSource).length,
  pairs: pairs.slice(0, 200),
};

const text = JSON.stringify(result, null, 2);
if (OUT) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text + "\n", "utf8");
  console.log(`[dedupe-audit] 已写入 ${OUT}`);
}
console.log(
  `[dedupe-audit] 扫描 ${result.scanned} 条 / 疑似重复 ${result.suspicious} 对（跨源 ${result.crossSource} 对）`
);
for (const p of result.pairs.slice(0, 10)) {
  console.log(
    `  ${p.score} #${p.a.id}[${p.a.source}] ${p.a.title}  <->  #${p.b.id}[${p.b.source}] ${p.b.title}`
  );
}
