/**
 * POC: better-sqlite3 替换 sql.js 的可行性 / 性能 / 写放大验证
 *
 * 用法：node scripts/poc-better-sqlite3.mjs
 *
 * 约束：
 *  - 全程只操作 data/zhxb.db 的**临时副本**（os.tmpdir()），不碰生产库
 *  - 不改 src/ 下任何文件；SCHEMA_SQL / FTS_SCHEMA_SQL 从源码里抠出来用
 *  - 结束后删除临时文件（KEEP=1 可保留）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROD_DB = path.join(ROOT, "data", "zhxb.db");
const SRC = path.join(ROOT, "src");
const LIB = path.join(SRC, "lib");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-poc-"));
const workDb = path.join(tmpDir, "zhxb.db");
fs.copyFileSync(PROD_DB, workDb);

const out = { env: {}, compat: {}, fts: {}, perf: {}, writeAmp: {}, migration: {} };
const created = [workDb, `${workDb}-wal`, `${workDb}-shm`];
const log = (...a) => console.log(...a);

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}
function bench(iters, fn) {
  for (let i = 0; i < 3; i++) fn(); // warmup
  const ts = [];
  for (let i = 0; i < iters; i++) {
    const t = performance.now();
    fn();
    ts.push(performance.now() - t);
  }
  return { median: +median(ts).toFixed(3), min: +Math.min(...ts).toFixed(3), n: iters };
}

/* ------------------------------------------------------------------ *
 * 0. 从源码抽取 SQL / 常量（不 import TS，避免 strip-types 依赖）
 * ------------------------------------------------------------------ */
function extractTemplate(file, name) {
  const src = fs.readFileSync(file, "utf8");
  const marker = `export const ${name} = \``;
  const i = src.indexOf(marker);
  if (i < 0) throw new Error(`找不到 ${name} in ${file}`);
  const start = i + marker.length;
  const end = src.indexOf("`;", start);
  if (end < 0) throw new Error(`${name} 未闭合`);
  return src.slice(start, end);
}
const SCHEMA_SQL = extractTemplate(path.join(LIB, "schema.ts"), "SCHEMA_SQL");
const FTS_SCHEMA_SQL = extractTemplate(path.join(LIB, "fts.ts"), "FTS_SCHEMA_SQL");
const ftsSrc = fs.readFileSync(path.join(LIB, "fts.ts"), "utf8");
const FTS_WEIGHTS = JSON.parse(
  ftsSrc.match(/export const FTS_WEIGHTS = (\[[^\]]+\])/)[1].replace(/\s+as const$/, "")
);

/* ------------------------------------------------------------------ *
 * 1. 从 fts.ts 原样移植的纯函数（tokenize / buildMatchQuery / bm25）
 * ------------------------------------------------------------------ */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const ASCII_WORD_RE = /[a-z0-9]/;
const PHRASE_SPLIT_RE = /[\s,，。、;；:：!！?？|/\\()（）[\]【】{}<>《》"'“”‘’~～`^*#@&%$=+]+/;
const K1 = 1.2;
const B = 0.75;

function tokenize(text) {
  const outTokens = [];
  let buf = "";
  for (const ch of String(text ?? "").toLowerCase()) {
    if (CJK_RE.test(ch)) {
      if (buf) {
        outTokens.push(buf);
        buf = "";
      }
      outTokens.push(ch);
    } else if (ASCII_WORD_RE.test(ch)) {
      buf += ch;
    } else if (buf) {
      outTokens.push(buf);
      buf = "";
    }
  }
  if (buf) outTokens.push(buf);
  return outTokens;
}
const tokenizeForIndex = (t) => tokenize(t).join(" ");

function buildMatchQuery(input) {
  const phrases = [];
  for (const part of String(input ?? "")
    .trim()
    .slice(0, 200)
    .split(PHRASE_SPLIT_RE)) {
    const tokens = tokenize(part);
    if (!tokens.length) continue;
    if (tokens.length === 1 && !CJK_RE.test(tokens[0])) phrases.push(`${tokens[0]}*`);
    else phrases.push(`"${tokens.join(" ")}"`);
    if (phrases.length >= 8) break;
  }
  return phrases.length ? phrases.join(" AND ") : null;
}

function parseMatchinfo(blob) {
  if (!blob) return [];
  const bytes =
    blob instanceof Uint8Array ? blob : blob instanceof ArrayBuffer ? new Uint8Array(blob) : null;
  if (!bytes || bytes.byteLength % 4 !== 0) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ints = [];
  for (let i = 0; i < bytes.byteLength / 4; i++) ints.push(view.getUint32(i * 4, true));
  return ints;
}

function bm25(ints, weights = FTS_WEIGHTS) {
  if (ints.length < 4) return 0;
  const phrases = ints[0];
  const cols = ints[1];
  const rows = ints[2];
  if (!phrases || !cols || !rows) return 0;
  const avgOffset = 3;
  const lenOffset = avgOffset + cols;
  const xOffset = lenOffset + cols;
  if (ints.length < xOffset + 3 * phrases * cols) return 0;
  let score = 0;
  for (let p = 0; p < phrases; p++) {
    for (let c = 0; c < cols; c++) {
      const base = xOffset + (p * cols + c) * 3;
      const hits = ints[base];
      if (!hits) continue;
      const docsWith = ints[base + 2];
      const avgLen = ints[avgOffset + c] || 0;
      const docLen = ints[lenOffset + c] || 0;
      const weight = weights[c] ?? 1;
      if (!weight) continue;
      const idf = Math.log(1 + (rows - docsWith + 0.5) / (docsWith + 0.5));
      const norm = avgLen > 0 ? docLen / avgLen : 1;
      const tf = (hits * (K1 + 1)) / (hits + K1 * (1 - B + B * norm));
      score += weight * idf * tf;
    }
  }
  return score;
}

/* ------------------------------------------------------------------ *
 * 2. 业务 SQL（从 queries.ts 原样复制）
 * ------------------------------------------------------------------ */
const FEED_SELECT = `
  SELECT p.*,
    c.name AS channel_name, c.prefix AS channel_prefix,
    c.color AS channel_color, c.slug AS channel_slug,
    (SELECT COUNT(*) FROM comments cm WHERE cm.post_id = p.id AND cm.status = 'published') AS comment_count,
    (SELECT IFNULL(SUM(l.clicks), 0) FROM post_links l WHERE l.post_id = p.id) AS clicks
  FROM posts p
  JOIN channels c ON c.id = p.channel_id
`;
const LIST_SQL = `${FEED_SELECT} WHERE p.status = 'published'
  ORDER BY p.is_pinned DESC, p.published_at DESC, p.id DESC LIMIT ? OFFSET ?`;
const COUNT_SQL = `SELECT COUNT(*) AS c FROM posts p JOIN channels c ON c.id = p.channel_id WHERE p.status = 'published'`;
const RANK_SQL = `SELECT p.id, p.title, p.hot, p.pv,
    c.prefix AS channel_prefix, c.color AS channel_color, c.name AS channel_name,
    (SELECT COUNT(*) FROM link_clicks lc WHERE lc.post_id = p.id AND lc.created_at >= ?) AS window_clicks,
    (SELECT COUNT(*) FROM link_clicks lc WHERE lc.post_id = p.id AND lc.created_at >= ?) * 3
      + p.hot * 2 + p.pv * 0.02 AS score
  FROM posts p JOIN channels c ON c.id = p.channel_id
  WHERE p.status = 'published'
  ORDER BY score DESC LIMIT 20`;
const FTS_CTE = `
  WITH hits AS (
    SELECT docid, fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score
    FROM posts_fts
    WHERE posts_fts MATCH ?
  )
`;
const FTS_SEARCH_SQL = `${FTS_CTE} ${FEED_SELECT} JOIN hits ON hits.docid = p.id
  WHERE p.status = 'published'
  ORDER BY p.is_pinned DESC, hits.score DESC, p.published_at DESC, p.id DESC
  LIMIT ? OFFSET ?`;
const FTS_COUNT_SQL = `${FTS_CTE} SELECT COUNT(*) AS c FROM hits JOIN posts p ON p.id = hits.docid WHERE p.status = 'published'`;

const INSERT_SQL = `INSERT INTO posts (channel_id, title, content, image, source_name, source_url,
  platform, price, coupon, status, is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
  VALUES (?, ?, ?, '', 'poc', 'https://poc.local', 'poc', 9.9, '', 'published', 0, 0, 0, 0, ?, ?, ?)`;

/* ------------------------------------------------------------------ *
 * 3. 打开两个引擎
 * ------------------------------------------------------------------ */
const Database = require("better-sqlite3");
const initSqlJs = require("sql.js");

out.env = {
  node: process.version,
  betterSqlite3: require("better-sqlite3/package.json").version,
  sqljs: require("sql.js/package.json").version,
  dbBytes: fs.statSync(PROD_DB).size,
  dbMB: +(fs.statSync(PROD_DB).size / 1048576).toFixed(2),
};

const bsql = new Database(workDb); // 磁盘模式，默认 journal=delete
bsql.pragma("journal_mode = WAL");
bsql.pragma("synchronous = NORMAL");
bsql.function("cjk_tokens", (text) => tokenizeForIndex(String(text ?? "")));
bsql.function("fts_rank", (blob, w0, w1, w2) =>
  bm25(parseMatchinfo(blob), [Number(w0), Number(w1), Number(w2)])
);

const wasmBinary = Uint8Array.from(
  fs.readFileSync(path.join(ROOT, "node_modules/sql.js/dist/sql-wasm.wasm"))
).buffer;
const SQL = await initSqlJs({ wasmBinary });
/** sql.js 侧始终持有一份「内存副本」，用于对比读性能 */
const sdb = new SQL.Database(new Uint8Array(fs.readFileSync(PROD_DB)));
function registerSqljsFns() {
  sdb.create_function("cjk_tokens", (t) => tokenizeForIndex(String(t ?? "")));
  sdb.create_function("fts_rank", (blob, w0, w1, w2) =>
    bm25(parseMatchinfo(blob), [Number(w0), Number(w1), Number(w2)])
  );
}
registerSqljsFns();

const sjsAll = (db, sql, params = []) => {
  const st = db.prepare(sql);
  st.bind(params);
  const rows = [];
  while (st.step()) rows.push(st.getAsObject());
  st.free();
  return rows;
};

/* ------------------------------------------------------------------ *
 * 4. 兼容性
 * ------------------------------------------------------------------ */
const compat = (out.compat = {});
compat.postsCount = bsql.prepare("SELECT COUNT(*) AS c FROM posts").get().c;
compat.sample = Object.keys(bsql.prepare("SELECT * FROM posts LIMIT 1").get() ?? {});
compat.tables = bsql
  .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
  .all()
  .map((r) => r.name);
compat.ftsTable = bsql.prepare("SELECT sql FROM sqlite_master WHERE name = 'posts_fts'").get()?.sql;
compat.sqliteVersion = bsql.prepare("SELECT sqlite_version() AS v").get().v;
try {
  bsql.exec(SCHEMA_SQL);
  compat.schemaSqlRerun = "ok";
} catch (e) {
  compat.schemaSqlRerun = `FAIL: ${e.message}`;
}
try {
  bsql.exec(FTS_SCHEMA_SQL); // CREATE VIRTUAL TABLE ... USING fts4 必须能跑
  compat.ftsSchemaRerun = "ok";
} catch (e) {
  compat.ftsSchemaRerun = `FAIL: ${e.message}`;
}
compat.ftsRowCount = bsql.prepare("SELECT COUNT(*) AS c FROM posts_fts").get().c;
compat.ftsVersion =
  bsql.prepare("SELECT v FROM channels_meta WHERE k='fts_version'").get()?.v ?? null;
compat.triggers = bsql
  .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'posts_fts%'")
  .all()
  .map((r) => r.name);
compat.postsEqualsFts = compat.postsCount === compat.ftsRowCount;

/* ------------------------------------------------------------------ *
 * 5. FTS 一致性：better-sqlite3 vs sql.js 同一条真实搜索
 * ------------------------------------------------------------------ */
const queries = ["京东", "红包 淘宝", "线报"];
const ftsCmp = (out.fts = { weights: FTS_WEIGHTS, queries: [] });
for (const q of queries) {
  const match = buildMatchQuery(q);
  if (!match) continue;
  const sql = `SELECT docid, fts_rank(matchinfo(posts_fts,'pcnalx'), ?, ?, ?) AS score
               FROM posts_fts WHERE posts_fts MATCH ?
               ORDER BY score DESC, docid ASC`;
  const bRows = bsql.prepare(sql).all(...FTS_WEIGHTS, match);
  const sRows = sjsAll(sdb, sql, [...FTS_WEIGHTS, match]);
  let maxDelta = 0;
  let mismatch = 0;
  const n = Math.min(bRows.length, sRows.length);
  for (let i = 0; i < n; i++) {
    if (Number(bRows[i].docid) !== Number(sRows[i].docid)) mismatch++;
    maxDelta = Math.max(maxDelta, Math.abs(bRows[i].score - sRows[i].score));
  }
  // 完整取数（含 JOIN posts / 分页）也要一致
  const itemsB = bsql
    .prepare(FTS_SEARCH_SQL)
    .all(...FTS_WEIGHTS, match, 50, 0)
    .map((r) => r.id);
  const itemsS = sjsAll(sdb, FTS_SEARCH_SQL, [...FTS_WEIGHTS, match, 50, 0]).map((r) =>
    Number(r.id)
  );
  const totalB = bsql.prepare(FTS_COUNT_SQL).get(...FTS_WEIGHTS, match).c;
  const totalS = Number(sjsAll(sdb, FTS_COUNT_SQL, [...FTS_WEIGHTS, match])[0].c);
  ftsCmp.queries.push({
    q,
    match,
    hitsB: bRows.length,
    hitsS: sRows.length,
    orderMismatch: mismatch,
    maxScoreDelta: +maxDelta.toFixed(9),
    itemsEqual: JSON.stringify(itemsB) === JSON.stringify(itemsS),
    totalB,
    totalS,
  });
}
ftsCmp.verdict = ftsCmp.queries.every(
  (r) =>
    r.hitsB === r.hitsS &&
    r.orderMismatch === 0 &&
    r.maxScoreDelta < 1e-9 &&
    r.itemsEqual &&
    r.totalB === r.totalS
)
  ? "1:1"
  : "DIFF";

/* ------------------------------------------------------------------ *
 * 6. 读性能对比
 * ------------------------------------------------------------------ */
const nowStamp = new Date().toISOString().replace("T", " ").slice(0, 19);
const since = nowStamp;

const listB = bsql.prepare(LIST_SQL);
const rankB = bsql.prepare(RANK_SQL);
const countB = bsql.prepare(COUNT_SQL);
const searchB = bsql.prepare(FTS_SEARCH_SQL);
const matchJd = buildMatchQuery("京东");

out.perf.listPosts = {
  sqljs: bench(30, () => {
    sjsAll(sdb, LIST_SQL, [50, 0]);
    sjsAll(sdb, COUNT_SQL, []);
  }),
  better: bench(30, () => {
    listB.all(50, 0);
    countB.get();
  }),
  note: "含 COUNT(*) + 列表两条语句（与 listPostsUncached 一致）",
};
out.perf.rankPosts = {
  sqljs: bench(15, () => sjsAll(sdb, RANK_SQL, [since, since])),
  better: bench(15, () => rankB.all(since, since)),
};
// FTS 拆三层测：① 纯 MATCH+打分 ② 纯 COUNT ③ 完整取数（含 FEED_SELECT 相关子查询）
const MATCH_ONLY_SQL = `SELECT docid, fts_rank(matchinfo(posts_fts,'pcnalx'), ?, ?, ?) AS score
  FROM posts_fts WHERE posts_fts MATCH ? ORDER BY score DESC, docid ASC`;
const MATCH_COUNT_SQL = `SELECT COUNT(*) AS c FROM posts_fts WHERE posts_fts MATCH ?`;
const once = (fn) => {
  const t = performance.now();
  fn();
  return +(performance.now() - t).toFixed(1);
};
const matchRb = buildMatchQuery("红包 淘宝");

out.perf.ftsSearch = {
  sel: "京东（3116 命中）",
  matchOnly: {
    sqljs: bench(10, () => sjsAll(sdb, MATCH_ONLY_SQL, [...FTS_WEIGHTS, matchJd])),
    better: bench(10, () => bsql.prepare(MATCH_ONLY_SQL).all(...FTS_WEIGHTS, matchJd)),
  },
  matchCount: {
    sqljs: bench(10, () => sjsAll(sdb, MATCH_COUNT_SQL, [matchJd])),
    better: bench(10, () => bsql.prepare(MATCH_COUNT_SQL).get(matchJd)),
  },
  searchFullBroad: {
    note: "单次，不做 warmup（太慢）",
    sqljs: once(() => {
      sjsAll(sdb, FTS_SEARCH_SQL, [...FTS_WEIGHTS, matchJd, 50, 0]);
      sjsAll(sdb, FTS_COUNT_SQL, [...FTS_WEIGHTS, matchJd]);
    }),
    better: once(() => {
      searchB.all(...FTS_WEIGHTS, matchJd, 50, 0);
      bsql.prepare(FTS_COUNT_SQL).get(...FTS_WEIGHTS, matchJd);
    }),
  },
  searchFullNarrow: {
    sel: "红包 淘宝（518 命中）",
    note: "单次：两个引擎都是 ~20s，说明瓶颈在查询计划而不是引擎",
    sqljs: once(() => {
      sjsAll(sdb, FTS_SEARCH_SQL, [...FTS_WEIGHTS, matchRb, 50, 0]);
      sjsAll(sdb, FTS_COUNT_SQL, [...FTS_WEIGHTS, matchRb]);
    }),
    better: once(() => {
      searchB.all(...FTS_WEIGHTS, matchRb, 50, 0);
      bsql.prepare(FTS_COUNT_SQL).get(...FTS_WEIGHTS, matchRb);
    }),
  },
};
// 取证：为什么 20s（命中数 518 与 3116 耗时一样 → 不是命中数问题）
out.perf.ftsSearch.plan = bsql
  .prepare(`EXPLAIN QUERY PLAN ${FTS_SEARCH_SQL}`)
  .all(...FTS_WEIGHTS, matchRb, 50, 0)
  .map((r) => r.detail);

// 对照：去掉 CTE，MATCH 直接写在主查询（现有 SQL 的修法，与引擎无关）
const FTS_FIXED_SQL = `SELECT p.*,
    c.name AS channel_name, c.prefix AS channel_prefix,
    c.color AS channel_color, c.slug AS channel_slug,
    (SELECT COUNT(*) FROM comments cm WHERE cm.post_id = p.id AND cm.status = 'published') AS comment_count,
    (SELECT IFNULL(SUM(l.clicks), 0) FROM post_links l WHERE l.post_id = p.id) AS clicks,
    fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score
  FROM posts_fts
  JOIN posts p ON p.id = posts_fts.docid
  JOIN channels c ON c.id = p.channel_id
  WHERE posts_fts MATCH ? AND p.status = 'published'
  ORDER BY p.is_pinned DESC, score DESC, p.published_at DESC, p.id DESC
  LIMIT ? OFFSET ?`;
out.perf.ftsSearch.searchFullFixed = {
  note: "同语义但不用 CTE：MATCH 能下推成虚表索引约束",
  sqljs: bench(10, () => sjsAll(sdb, FTS_FIXED_SQL, [...FTS_WEIGHTS, matchRb, 50, 0])),
  better: bench(10, () => bsql.prepare(FTS_FIXED_SQL).all(...FTS_WEIGHTS, matchRb, 50, 0)),
  plan: bsql
    .prepare(`EXPLAIN QUERY PLAN ${FTS_FIXED_SQL}`)
    .all(...FTS_WEIGHTS, matchRb, 50, 0)
    .map((r) => r.detail),
  sameItemsAsCurrent:
    JSON.stringify(
      bsql
        .prepare(FTS_FIXED_SQL)
        .all(...FTS_WEIGHTS, matchRb, 50, 0)
        .map((r) => r.id)
    ) === JSON.stringify(searchB.all(...FTS_WEIGHTS, matchRb, 50, 0).map((r) => r.id)),
};

// 控制变量：同一条 SQL 去掉 fts_rank UDF（只保留 MATCH），看 UDF 回调占多少
const FTS_FIXED_NOUDF_SQL = FTS_FIXED_SQL.replace(
  "fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score",
  "0 AS score"
);
out.perf.ftsSearch.searchFullFixedNoUdf = {
  sqljs: bench(10, () => sjsAll(sdb, FTS_FIXED_NOUDF_SQL, [matchRb, 50, 0])),
  better: bench(10, () => bsql.prepare(FTS_FIXED_NOUDF_SQL).all(matchRb, 50, 0)),
};

// 两个引擎的 SQLite 版本 / 计划是否一致（决定 20s 是引擎问题还是计划问题）
out.perf.ftsSearch.engines = {
  sqljsVersion: sdb.exec("SELECT sqlite_version()")[0].values[0][0],
  betterVersion: bsql.prepare("SELECT sqlite_version() AS v").get().v,
  sqljsPlanOfCurrent: sdb
    .exec(`EXPLAIN QUERY PLAN ${FTS_SEARCH_SQL}`, [...FTS_WEIGHTS, matchRb, 50, 0])[0]
    .values.map((r) => String(r[3])),
};

// 推荐修法：MATERIALIZED CTE（先物化 518 行命中，再 join 全表）
const FTS_MAT_SQL = `WITH hits AS MATERIALIZED (
    SELECT docid, fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score
    FROM posts_fts WHERE posts_fts MATCH ?
  )
  ${FEED_SELECT} JOIN hits ON hits.docid = p.id
  WHERE p.status = 'published'
  ORDER BY p.is_pinned DESC, hits.score DESC, p.published_at DESC, p.id DESC
  LIMIT ? OFFSET ?`;
out.perf.ftsSearch.searchFullMaterialized = {
  note: "唯一改动：WITH hits AS MATERIALIZED (...)（SQLite 3.35+）",
  sqljs: bench(10, () => {
    sjsAll(sdb, FTS_MAT_SQL, [...FTS_WEIGHTS, matchRb, 50, 0]);
    sjsAll(sdb, FTS_COUNT_SQL, [...FTS_WEIGHTS, matchRb]);
  }),
  better: bench(10, () => {
    bsql.prepare(FTS_MAT_SQL).all(...FTS_WEIGHTS, matchRb, 50, 0);
    bsql.prepare(FTS_COUNT_SQL).get(...FTS_WEIGHTS, matchRb);
  }),
  plan: bsql
    .prepare(`EXPLAIN QUERY PLAN ${FTS_MAT_SQL}`)
    .all(...FTS_WEIGHTS, matchRb, 50, 0)
    .map((r) => r.detail),
  sameItemsAsCurrent:
    JSON.stringify(
      bsql
        .prepare(FTS_MAT_SQL)
        .all(...FTS_WEIGHTS, matchRb, 50, 0)
        .map((r) => r.id)
    ) === JSON.stringify(searchB.all(...FTS_WEIGHTS, matchRb, 50, 0).map((r) => r.id)),
};

/* ------------------------------------------------------------------ *
 * 7. 写入：sql.js (insert + export 全库) vs better-sqlite3 (WAL insert)
 * ------------------------------------------------------------------ */
const N = 20;
const chId = sdb.exec("SELECT id FROM channels ORDER BY id LIMIT 1")[0].values[0][0];

const sqljsInsert = [];
const sqljsExportBytes = [];
const sqljsExportMs = [];
// 注意：export() 会「关库→重开」，之前 prepare 的 statement 全部失效（Statement closed），
// 所以每次都要重新 prepare —— 这本身就是 sql.js 的隐性成本之一。
for (let i = 0; i < N; i++) {
  const tInsert = performance.now();
  sdb.run(INSERT_SQL, [
    chId,
    `POC sql.js 写入测试 ${i}`,
    "正文",
    nowStamp,
    `poc-js-${process.pid}-${i}`,
    nowStamp,
  ]);
  const tExport = performance.now();
  const buf = sdb.export(); // 生产环境每次 flush 都会走这里
  const tEnd = performance.now();
  sqljsInsert.push(tEnd - tInsert);
  sqljsExportMs.push(tEnd - tExport);
  sqljsExportBytes.push(buf.length);
  registerSqljsFns(); // export() 关库重开 → 自定义函数丢失，这本身就是迁移理由之一
}

const walPath = `${workDb}-wal`;
const walStart = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
const mainStart = fs.statSync(workDb).size;
const insertB = bsql.prepare(INSERT_SQL);
const bInsertMs = [];
for (let i = 0; i < N; i++) {
  const t = performance.now();
  insertB.run(
    chId,
    `POC better 写入测试 ${i}`,
    "正文",
    nowStamp,
    `poc-b-${process.pid}-${i}`,
    nowStamp
  );
  bInsertMs.push(performance.now() - t);
}
const walAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;

// 事务批量（采集一轮常见形态）
const bTx = [];
for (let round = 0; round < 5; round++) {
  const t = performance.now();
  const tx = bsql.transaction(() => {
    for (let i = 0; i < 50; i++)
      insertB.run(
        chId,
        `POC batch ${round}-${i}`,
        "正文",
        nowStamp,
        `poc-tx-${process.pid}-${round}-${i}`,
        nowStamp
      );
  });
  tx();
  bTx.push(performance.now() - t);
}

out.perf.insert = {
  sqljs_insert_plus_export: {
    median: +median(sqljsInsert).toFixed(3),
    min: +Math.min(...sqljsInsert).toFixed(3),
    n: N,
  },
  better_insert_wal: {
    median: +median(bInsertMs).toFixed(3),
    min: +Math.min(...bInsertMs).toFixed(3),
    n: N,
  },
  better_batch_50_in_tx: {
    median: +median(bTx).toFixed(3),
    perRow: +(median(bTx) / 50).toFixed(3),
    n: 5,
  },
};

/* ------------------------------------------------------------------ *
 * 8. 写放大
 * ------------------------------------------------------------------ */
bsql.pragma("wal_checkpoint(TRUNCATE)");
const pageInfo = bsql.pragma("page_count")[0].page_count;
const freelist = bsql.pragma("freelist_count")[0].freelist_count;
const pageSize = bsql.pragma("page_size")[0].page_size;
const mainAfter = fs.statSync(workDb).size;
const exportBytes = median(sqljsExportBytes);

// sql.js 生产 flush() 的真身：export + writeFileSync + rename（含磁盘 IO）
const flushMs = [];
const flushTarget = path.join(tmpDir, "flush.db");
for (let i = 0; i < 10; i++) {
  const t = performance.now();
  const buf = Buffer.from(sdb.export());
  const tmpFile = `${flushTarget}.tmp`;
  fs.writeFileSync(tmpFile, buf);
  fs.renameSync(tmpFile, flushTarget);
  registerSqljsFns();
  flushMs.push(performance.now() - t);
}
out.writeAmp = {
  sqljs_flush_bytes_per_write: exportBytes,
  sqljs_flush_mb: +(exportBytes / 1048576).toFixed(2),
  sqljs_export_only_ms: {
    median: +median(sqljsExportMs).toFixed(3),
    min: +Math.min(...sqljsExportMs).toFixed(3),
    n: sqljsExportMs.length,
  },
  sqljs_flush_total_ms: {
    median: +median(flushMs).toFixed(3),
    min: +Math.min(...flushMs).toFixed(3),
    n: flushMs.length,
    note: "export + writeFileSync + rename（= 生产 flush() 全流程）",
  },
  better_wal_bytes_total_20_inserts: walAfter - walStart,
  better_wal_bytes_per_insert: Math.round((walAfter - walStart) / N),
  better_main_growth_after_checkpoint_bytes: mainAfter - mainStart,
  better_page_count_after: pageInfo,
  better_freelist_pages: freelist,
  better_page_size: pageSize,
  factor_vs_sqljs: +(exportBytes / Math.max(1, (walAfter - walStart) / N)).toFixed(1),
  daily_rounds: 265,
};

/* ------------------------------------------------------------------ *
 * 9. 迁移面：扫 src/ 里 sql.js 专有 API 的调用点
 * ------------------------------------------------------------------ */
const apiPatterns = [
  ["db.exec(", /\.exec\(/g],
  ["db.run(", /\.run\(/g],
  ["db.prepare(", /\.prepare\(/g],
  ["stmt.step()", /\.step\(\)/g],
  ["getAsObject", /getAsObject/g],
  ["stmt.free()", /\.free\(\)/g],
  ["create_function", /create_function/g],
  ["db.export()", /\.export\(\)/g],
  ["new SQL.Database", /new SQL\.Database/g],
  ["last_insert_rowid", /last_insert_rowid/g],
  ["initSqlJs", /initSqlJs/g],
  ["wasm", /sql-wasm|wasmBinary/g],
];
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) files.push(p);
  }
})(SRC);

const perFile = [];
const totals = Object.fromEntries(apiPatterns.map(([k]) => [k, 0]));
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  const hits = {};
  let n = 0;
  for (const [name, re] of apiPatterns) {
    const c = (text.match(re) ?? []).length;
    if (c) {
      hits[name] = c;
      totals[name] += c;
      n += c;
    }
  }
  if (n)
    perFile.push({ file: path.relative(ROOT, f), lines: text.split("\n").length, hits, total: n });
}
perFile.sort((a, b) => b.total - a.total);
const dbImporters = files.filter((f) =>
  /from ["'](?:@\/lib\/db|\.\.\/lib\/db|\.\/db)["']/.test(fs.readFileSync(f, "utf8"))
);
out.migration = {
  srcFilesScanned: files.length,
  filesTouchingSqljsApi: perFile.length,
  topFiles: perFile.slice(0, 12),
  totals,
  totalCallSites: Object.values(totals).reduce((a, b) => a + b, 0),
  filesImportingDbHelpers: dbImporters.length,
  // 需要「真改」的只有 db.ts + fts.ts(+migrations/defaults/seed/demo-purge 的类型签名)
  mustRewrite: [
    "src/lib/db.ts (全量替换：open/export/flush → WAL + prepared stmt，~210 行)",
    "src/lib/fts.ts (Database 类型 + create_function → db.function，~15 行)",
    "src/lib/migrations.ts (BEGIN/COMMIT via db.run → db.transaction，~10 行)",
    "src/lib/defaults.ts / seed.ts / demo-purge.ts (db.exec()[0].values → .get()/.all()，~40 处)",
  ],
};

/* ------------------------------------------------------------------ *
 * 输出
 * ------------------------------------------------------------------ */
log("\n===== POC better-sqlite3 vs sql.js =====");
log(JSON.stringify(out, null, 2));

if (!process.env.KEEP) {
  try {
    bsql.close();
  } catch {}
  for (const f of created) fs.rmSync(f, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  log(`\n[cleanup] 已删除临时库 ${tmpDir}`);
} else {
  log(`\n[keep] 临时库保留在 ${tmpDir}`);
}
