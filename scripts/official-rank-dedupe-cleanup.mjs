#!/usr/bin/env node
/**
 * 「官方热榜」存量重复帖清理：同平台内标题相似的 published 帖分组，每组保留
 * created_at 最新（并列取 id 最大）一条，删其余。
 *
 *   node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs               # 默认 dry-run（只读零写库）
 *   node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs --apply       # 单事务整体写库 + BUSY 退避重试
 *   node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs --self-test   # :memory: 自建样本自测，不碰真实库
 *   DB_PATH=data/zhxb.db node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs
 *
 * 范围（与 official-rank-copy-backfill.mjs 同一 SELECT 口径）：
 *   JOIN channels c ON c.id = p.channel_id
 *   WHERE c.slug = 'official-rank' AND p.source_name = '线报局 · 官方热榜'
 *     AND p.status = 'published' AND p.fingerprint LIKE 'official-rank|%'
 *
 * 分组判据（与入库查重 src/lib/dedupe.ts 的 findDuplicate 完全同款语义）：
 *   - fingerprint 形如 official-rank|<platform>|<date>|<digest>，按 split('|')[1]
 *     分平台组（异常 fingerprint 归 'unknown'）；不同平台永不合并；
 *   - 组内逐对 findDuplicate(title, [other], 0.82, {price})：
 *     价格差 >15% 不合并、标题数字集合不相交不合并、三元组 Jaccard >= 0.82 合并；
 *   - 命中对做并查集连通分量（帖量小，O(n^2) 可接受）。
 *
 * 删除件套照 scripts/dedupe-cjx8.mjs 的 deleteOne：8 张子表逐表
 * DELETE WHERE post_id=?，再 DELETE FROM posts WHERE id=?；
 * posts_fts_ad AFTER DELETE 触发器自动清 posts_fts。
 * 不写 deleted_fingerprints（官方热榜不走 ingest 查重路径）。
 *
 * --apply 安全件套：
 *   - 事务首条语句做 cjk_tokens() 探针：生产库 posts_fts_ai/au 触发器依赖该自定义
 *     函数，忘注册（BUG经验录 164.5 教训）时在删除任何行之前抛
 *     SqliteError: no such function: cjk_tokens 并整体回滚、零写入；
 *   - 全部删除包在单个 db.transaction 里，SQLITE_BUSY 重试最多 8 次、
 *     250ms 起步指数退避（只重试事务本身）。
 *
 * 摘要（末行单行 JSON）：{mode, groups, matched, kept, removed, busyRetries}
 *   groups = 重复分量数（成员数 >= 2）；matched = 扫描的 published 帖数；
 *   kept = matched - removed；removed = 实际删除数（dry-run 为计划删除数）。
 */
import path from "node:path";

import Database from "better-sqlite3";

import { findDuplicate } from "../src/lib/dedupe.ts";
import { FTS_SCHEMA_SQL, registerFtsFunctions } from "../src/lib/fts.ts";
import { SqlJsCompat } from "../src/lib/sqlite-driver.ts";

process.umask(0o077);

const SOURCE_NAME = "线报局 · 官方热榜";
const THRESHOLD = 0.82;
const BUSY_MAX_RETRIES = 8;
const BUSY_BASE_MS = 250;

const SELECT_POSTS = `
  SELECT p.id, p.title, p.price, p.created_at, p.fingerprint
  FROM posts p
  JOIN channels c ON c.id = p.channel_id
  WHERE c.slug = 'official-rank'
    AND p.source_name = ?
    AND p.status = 'published'
    AND p.fingerprint LIKE 'official-rank|%'
  ORDER BY p.id ASC`;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** fingerprint 平台段：official-rank|jd|20261231|<digest> -> jd；异常 fingerprint 归 'unknown' */
function platformOf(fingerprint) {
  const parts = String(fingerprint ?? "").split("|");
  return parts.length >= 3 && parts[1] ? parts[1] : "unknown";
}

function shortTitle(title) {
  const s = String(title ?? "");
  return s.length > 30 ? `${s.slice(0, 30)}…` : s;
}

/** created_at -> 时间戳（不可解析归 0）；并列时用 id 决胜 */
function recency(row) {
  const t = Date.parse(String(row.created_at ?? ""));
  return Number.isNaN(t) ? 0 : t;
}

function pickKept(members) {
  return members.reduce((best, r) =>
    recency(r) > recency(best) || (recency(r) === recency(best) && r.id > best.id) ? r : best
  );
}

/** 同平台内逐对 findDuplicate 判重，返回并查集连通分量（成员按 id 升序） */
function buildComponents(rows) {
  const byPlatform = new Map();
  for (const row of rows) {
    const key = platformOf(row.fingerprint);
    if (!byPlatform.has(key)) byPlatform.set(key, []);
    byPlatform.get(key).push(row);
  }

  const parent = new Map();
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(x) !== root) {
      const next = parent.get(x);
      parent.set(x, root);
      x = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const members of byPlatform.values()) {
    for (const m of members) parent.set(m.id, m.id);
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const hit = findDuplicate(members[i].title, [members[j]], THRESHOLD, {
          price: members[i].price,
        });
        if (hit) union(members[i].id, members[j].id);
      }
    }
  }

  const comps = new Map();
  for (const row of rows) {
    const root = find(row.id);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(row);
  }
  const components = [...comps.values()].map((members) => [...members].sort((a, b) => a.id - b.id));
  components.sort((a, b) => a[0].id - b[0].id);
  return components;
}

/** 计划删除清单：每个 size>=2 的分量保留最新一条，其余为删除目标 */
function planCleanup(rows) {
  const components = buildComponents(rows);
  const dupGroups = components.filter((members) => members.length >= 2);
  const removed = [];
  for (const members of dupGroups) {
    const keep = pickKept(members);
    for (const r of members) if (r.id !== keep.id) removed.push(r);
  }
  removed.sort((a, b) => a.id - b.id);
  return { components, dupGroups, removed };
}

/** 单帖删除件套（照 dedupe-cjx8.mjs）：8 张子表 + posts；FTS 由 AFTER DELETE 触发器同步 */
function deleteOne(db, id) {
  for (const table of CHILD_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE post_id = ?`).run(id);
  }
  return db.prepare("DELETE FROM posts WHERE id = ?").run(id).changes === 1;
}

/** 对一个已打开的 db 跑完整流程；dry-run 只读零写库 */
async function runOnDb(db, apply) {
  const rows = db.prepare(SELECT_POSTS).all(SOURCE_NAME);
  const { dupGroups, removed } = planCleanup(rows);

  for (const members of dupGroups) {
    const keep = pickKept(members);
    console.log(
      `组 [${platformOf(members[0].fingerprint)}] ${members.length} 条相似帖，保留 #${keep.id}：`
    );
    for (const r of members) {
      console.log(
        `  ${r.id === keep.id ? "KEPT" : "DEL "} #${r.id} ${String(r.created_at ?? "")} ${shortTitle(r.title)}`
      );
    }
  }

  let deletedCount = 0;
  let busyRetries = 0;
  if (apply && removed.length > 0) {
    const tx = db.transaction(() => {
      // 探针：确认触发器链路所需的 cjk_tokens() 已在连接上注册。忘注册时在删除
      // 任何行之前抛 SqliteError 并整体回滚（BUG经验录 164.5 教训）。
      db.prepare("SELECT cjk_tokens('apply-probe') AS v").get();
      for (const target of removed) deleteOne(db, target.id);
      return removed.length;
    });
    let attempt = 0;
    for (;;) {
      try {
        deletedCount = tx();
        break;
      } catch (err) {
        if (String(err?.code ?? "").includes("SQLITE_BUSY") && attempt < BUSY_MAX_RETRIES) {
          attempt++;
          busyRetries = attempt;
          await sleep(BUSY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
    }
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    groups: dupGroups.length,
    matched: rows.length,
    kept: rows.length - deletedCount,
    removed: deletedCount,
    busyRetries,
  };
  if (!apply) summary.removed = removed.length;
  if (!apply) summary.kept = rows.length - removed.length;
  console.log(JSON.stringify(summary));
  return summary;
}

function printUsage() {
  console.log(`用法：
  node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs               # 默认 dry-run（零写库，readonly）
  node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs --apply       # 单事务整体写库 + BUSY 退避重试
  node --experimental-strip-types scripts/official-rank-dedupe-cleanup.mjs --self-test   # :memory: 自测，不碰真实库

参数：
  --apply       真正写库；缺省为 dry-run，只输出重复分组明细（id / created_at / 标题前 30 字）
  --self-test   在 :memory: 数据库自建样本帖，验证分组语义 / FTS 触发器 / 事务回滚 / dry-run 零写库
  --help        显示本帮助

环境：
  DB_PATH       SQLite 路径，缺省 data/zhxb.db（相对当前工作目录）

退出码：0 成功（含 removed=0）；1 DB 不存在 / 自测失败；2 未知参数。
输出：重复分组明细 + 末行单行 JSON 摘要 {mode, groups, matched, kept, removed, busyRetries}。`);
}

/* ------------------------------ 自测 ------------------------------ */

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', price REAL, status TEXT NOT NULL DEFAULT 'published',
      source_name TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '', platform TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE link_clicks (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE favorites (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE read_marks (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE push_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE post_links (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE post_images (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE comment_links (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
    CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, ts TEXT NOT NULL DEFAULT '');
  `);
  return db;
}

function insertPost(db, { title, price, fingerprint, createdAt, content = "" }) {
  return Number(
    db
      .prepare(
        "INSERT INTO posts (channel_id, title, content, price, status, source_name, fingerprint, created_at) VALUES (1, ?, ?, ?, 'published', ?, ?, ?)"
      )
      .run(title, content, price, SOURCE_NAME, fingerprint, createdAt).lastInsertRowid
  );
}

/** 全库快照：posts + posts_fts + link_clicks，用于零写库/回滚断言 */
function snapshot(db) {
  return JSON.stringify({
    posts: db
      .prepare(
        "SELECT id, channel_id, title, price, status, source_name, fingerprint, created_at, platform FROM posts ORDER BY id"
      )
      .all(),
    fts: db.prepare("SELECT docid FROM posts_fts ORDER BY docid").all(),
    clicks: db.prepare("SELECT id, post_id FROM link_clicks ORDER BY id").all(),
  });
}

async function selfTest() {
  const failures = [];
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` :: ${detail}` : ""}`);
    if (!ok) failures.push(name);
  };

  const db = createTestDb();
  db.prepare("INSERT INTO channels (slug, name) VALUES ('official-rank', '官方热榜')").run();

  const T = "京东热销榜 Top1 电动牙刷 29.9元";
  insertPost(db, {
    title: T,
    price: 29.9,
    fingerprint: "official-rank|jd|20261231|aaa",
    createdAt: "2026-12-31 08:00:00",
  }); // id 1
  insertPost(db, {
    title: T,
    price: 29.9,
    fingerprint: "official-rank|jd|20261231|aaa",
    createdAt: "2026-12-31 10:00:00",
  }); // id 2（最新，保留）
  insertPost(db, {
    title: T,
    price: 29.9,
    fingerprint: "official-rank|jd|20261231|aaa",
    createdAt: "2026-12-31 09:00:00",
  }); // id 3
  insertPost(db, {
    title: T,
    price: 29.9,
    fingerprint: "official-rank|tb|20261231|bbb",
    createdAt: "2026-12-31 07:00:00",
  }); // id 4（tb，不同平台）
  insertPost(db, {
    title: T,
    price: 99.9,
    fingerprint: "official-rank|jd|20261231|ccc",
    createdAt: "2026-12-31 11:00:00",
  }); // id 5（价格差 >15%）
  insertPost(db, {
    title: "无关帖 每日签到领积分",
    price: null,
    fingerprint: "official-rank|9",
    createdAt: "2026-12-31 06:00:00",
  }); // id 6（异常 fingerprint -> unknown）
  db.prepare("INSERT INTO link_clicks (post_id, ts) VALUES (1, 'x')").run();
  db.prepare("INSERT INTO link_clicks (post_id, ts) VALUES (3, 'x')").run();
  // 帖子先于 FTS 虚表存在（此时 cjk_tokens 未注册，触发器尚未建立，插入不受影响）：
  // 建好虚表后手工灌一行原始内容，让 posts_fts 与 posts 行数一致，
  // 这样 AFTER DELETE 触发器的同步效果可被断言（被删行从索引消失）。
  db.exec(FTS_SCHEMA_SQL);
  db.exec(
    "INSERT INTO posts_fts(docid, title, platform, content) SELECT id, title, platform, content FROM posts"
  );

  // ---- d) 分组语义（纯计算层断言）+ e) dry-run 零写库 ----
  const rows = db.prepare(SELECT_POSTS).all(SOURCE_NAME);
  const planned = planCleanup(rows);
  const keptId = pickKept(planned.dupGroups[0]).id;
  check(
    "分组语义：3 条相似帖分 1 组、计划删 2 条",
    planned.dupGroups.length === 1 && planned.removed.length === 2,
    JSON.stringify(planned.removed.map((r) => r.id))
  );
  check("分组语义：保留 created_at 最新（id=2）而非 id 最大", keptId === 2, `keptId=${keptId}`);
  const plannedIds = planned.removed.map((r) => r.id).sort((a, b) => a - b);
  check(
    "分组语义：不同平台同标题不合并（tb 帖 id=4 保留）",
    !plannedIds.includes(4),
    JSON.stringify(plannedIds)
  );
  check(
    "分组语义：价格差>15% 不合并（jd 99.9 帖 id=5 保留）",
    !plannedIds.includes(5),
    JSON.stringify(plannedIds)
  );

  const before = snapshot(db);
  const dry = await runOnDb(db, false);
  check(
    "dry-run 摘要 {mode:dry-run, groups:1, matched:6, kept:4, removed:2, busyRetries:0}",
    dry.mode === "dry-run" &&
      dry.groups === 1 &&
      dry.matched === 6 &&
      dry.kept === 4 &&
      dry.removed === 2 &&
      dry.busyRetries === 0,
    JSON.stringify(dry)
  );
  check("dry-run 零写库（前后快照一致）", snapshot(db) === before);

  // ---- a) 未注册 cjk_tokens：apply 抛 SqliteError 并回滚零写入 ----
  const beforeApply = snapshot(db);
  let ftsThrew = false;
  try {
    await runOnDb(db, true);
  } catch (err) {
    ftsThrew = String(err.message).includes("no such function: cjk_tokens");
  }
  check("apply 未注册 cjk_tokens 抛 no such function: cjk_tokens", ftsThrew);
  check("apply 未注册 cjk_tokens 回滚零写库", snapshot(db) === beforeApply);

  // ---- b) 注册后 apply 成功，posts_fts 索引同步（被删行从索引消失）----
  registerFtsFunctions(new SqlJsCompat(db));
  const applied = await runOnDb(db, true);
  check(
    "FTS 注册后 apply 成功 removed=2",
    applied.mode === "apply" && applied.removed === 2,
    JSON.stringify(applied)
  );
  const postIds = db
    .prepare("SELECT id FROM posts ORDER BY id")
    .all()
    .map((r) => r.id);
  check(
    "apply 后 posts 1/3 已删除、2/4/5/6 保留",
    JSON.stringify(postIds) === "[2,4,5,6]",
    JSON.stringify(postIds)
  );
  const ftsDocids = db
    .prepare("SELECT docid FROM posts_fts ORDER BY docid")
    .all()
    .map((r) => r.docid);
  check(
    "posts_fts 索引同步：被删行 docid 1/3 消失、其余仍在",
    JSON.stringify(ftsDocids) === "[2,4,5,6]",
    JSON.stringify(ftsDocids)
  );
  const clickIds = db
    .prepare("SELECT post_id FROM link_clicks ORDER BY post_id")
    .all()
    .map((r) => r.post_id);
  check(
    "删除件套：被删帖的 link_clicks 行一并删除",
    JSON.stringify(clickIds) === "[]",
    JSON.stringify(clickIds)
  );

  // ---- c) 事务回滚注入：目标 id 的 DELETE 抛错，断言先删的行被回滚 ----
  const T2 = "京东热销榜 Top2 蓝牙耳机 59元";
  insertPost(db, {
    title: T2,
    price: 59,
    fingerprint: "official-rank|jd|20270101|ddd",
    createdAt: "2027-01-01 08:00:00",
  }); // id 7
  insertPost(db, {
    title: T2,
    price: 59,
    fingerprint: "official-rank|jd|20270101|ddd",
    createdAt: "2027-01-01 10:00:00",
  }); // id 8（最新，保留）
  insertPost(db, {
    title: T2,
    price: 59,
    fingerprint: "official-rank|jd|20270101|ddd",
    createdAt: "2027-01-01 09:00:00",
  }); // id 9
  db.prepare("INSERT INTO link_clicks (post_id, ts) VALUES (7, 'x')").run();
  db.prepare("INSERT INTO link_clicks (post_id, ts) VALUES (9, 'x')").run();

  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    const stmt = origPrepare(sql, ...args);
    if (sql === "DELETE FROM posts WHERE id = ?") {
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...a) => {
        if (a[0] === 9) throw new Error("injected rollback");
        return origRun(...a);
      };
    }
    return stmt;
  };
  let threw = false;
  try {
    await runOnDb(db, true);
  } catch {
    threw = true;
  }
  db.prepare = origPrepare;

  check("事务回滚注入：apply 抛错冒泡", threw);
  const idsAfterInject = db
    .prepare("SELECT id FROM posts ORDER BY id")
    .all()
    .map((r) => r.id);
  check(
    "事务回滚注入：先删的 post 7（含子表行）被回滚",
    JSON.stringify(idsAfterInject) === "[2,4,5,6,7,8,9]",
    JSON.stringify(idsAfterInject)
  );
  const clicksAfterInject = db
    .prepare("SELECT post_id FROM link_clicks WHERE post_id IN (7, 9)")
    .all()
    .map((r) => r.post_id);
  check(
    "事务回滚注入：post 7/9 的 link_clicks 行被回滚",
    JSON.stringify(clicksAfterInject.sort()) === "[7,9]",
    JSON.stringify(clicksAfterInject)
  );
  const ftsAfterInject = db.prepare("SELECT docid FROM posts_fts WHERE docid = 7").all().length;
  check("事务回滚注入：posts_fts docid 7 仍在", ftsAfterInject === 1);

  // ---- 解除注入后恢复：再次 apply 正常删除 ----
  const recovered = await runOnDb(db, true);
  const idsAfterRecover = db
    .prepare("SELECT id FROM posts ORDER BY id")
    .all()
    .map((r) => r.id);
  check(
    "恢复：再次 apply 删 7/9 保留 8",
    recovered.removed === 2 && JSON.stringify(idsAfterRecover) === "[2,4,5,6,8]",
    JSON.stringify(idsAfterRecover)
  );
  const ftsAfterRecover = db
    .prepare("SELECT docid FROM posts_fts ORDER BY docid")
    .all()
    .map((r) => r.docid);
  check(
    "恢复后 posts_fts 同步：docid 7/9 消失、8 仍在",
    JSON.stringify(ftsAfterRecover) === "[2,4,5,6,8]",
    JSON.stringify(ftsAfterRecover)
  );

  console.log(failures.length === 0 ? "SELF-TEST OK" : `SELF-TEST FAILED: ${failures.join("; ")}`);
  db.close();
  return failures.length === 0 ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const help = argv.includes("--help");
  const selfTestFlag = argv.includes("--self-test");
  const known = new Set(["--apply", "--help", "--self-test"]);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    console.error(
      `[official-rank-dedupe-cleanup] 未知参数：${unknown.join(" ")}（用 --help 查看用法）`
    );
    process.exit(2);
  }
  if (help) {
    printUsage();
    process.exit(0);
  }
  if (selfTestFlag) process.exit(await selfTest());

  const file = path.resolve(process.cwd(), process.env.DB_PATH ?? path.join("data", "zhxb.db"));
  // 自测之外不支持 :memory:（--apply 需要真实文件）；dry-run 用 readonly 打开保证零写库
  let db;
  try {
    db = new Database(file, { readonly: !apply, fileMustExist: true });
  } catch (err) {
    console.error(`[official-rank-dedupe-cleanup] 无法打开数据库：${file} :: ${err.message}`);
    process.exit(1);
  }
  db.pragma("busy_timeout = 10000");
  if (apply) {
    // 真实库的 posts_fts_ai/au 触发器调用 cjk_tokens()（BUG经验录 164.5）：
    // 不注册会在 --apply 时抛 SqliteError: no such function: cjk_tokens。
    registerFtsFunctions(new SqlJsCompat(db));
  }
  try {
    await runOnDb(db, apply);
  } finally {
    db.close();
  }
}

await main();
