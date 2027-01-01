/**
 * PERF-01：stat_events (kind, created_at) 复合索引的源码定义与真实建库/迁移效果。
 *
 * 背景：后台统计与日聚合普遍按 kind + created_at 时间窗过滤；既有
 * idx_stat_events_target(kind, target_type, target_id, created_at) 的 created_at
 * 排在第 4 列，只能按 kind 扫全部行。新索引必须在「新库」和「已有库迁移」两条路径都生效，
 * 且不能被 guard 命中跳过整段 sql（参考 tests/migrations-expiry.test.ts 的风格）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";
import { invalidateReadCache } from "../src/lib/cache.ts";
import { INVALID_HIDE_SCORE } from "../src/lib/post-validity.ts";
import type { Database } from "sql.js";

// PERF-D 要真实调用 listPosts（走 getStore/queries.ts 全链路）：src/ 内部 import 不带扩展名，
// 测试进程补一个 .ts 解析钩子（与 queries.test.ts 同款，register 全局仅影响本测试进程）。
register("./support/loader.mjs", import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_NAME = "idx_stat_events_kind_time";
const INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_stat_events_kind_time ON stat_events\s*\(\s*kind\s*,\s*created_at\s*\)/i;
const KIND_TIME_QUERY = `EXPLAIN QUERY PLAN
  SELECT COUNT(*) pv, COUNT(DISTINCT visitor_key) uv FROM stat_events
  WHERE kind = 'pageview'
    AND created_at >= '2026-12-22 00:00:00'
    AND created_at < '2026-12-23 00:00:00'`;

function indexNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA index_list(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function indexColumns(db: SqlJsCompat, index: string): string[] {
  const res = db.exec(`PRAGMA index_info(${index})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function planText(db: SqlJsCompat, sql: string): string {
  return db
    .exec(sql)[0]
    .values.map((row) => String(row[row.length - 1]))
    .join("\n");
}

test("schema.ts 与 migrations.ts 源码都含幂等 idx_stat_events_kind_time 定义", () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  const migrationsSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "migrations.ts"), "utf8");
  assert.match(schemaSrc, INDEX_DEF, "schema.ts 缺少 idx_stat_events_kind_time");
  assert.match(migrationsSrc, INDEX_DEF, "migrations.ts 缺少 idx_stat_events_kind_time");

  // 老库 schema_migrations 已记到 v43，新索引必须放在一条版本号 > 43、无 guard 的新迁移里；
  // 若混进带单列 guard 的旧 sql 数组，guard 命中会跳过整段建索引语句。
  const carriers = MIGRATIONS.filter((m) => m.sql.some((stmt) => INDEX_DEF.test(stmt)));
  assert.equal(carriers.length, 1, "应只有一条迁移负责补该索引");
  assert.ok(carriers[0].version > 43, `迁移版本 ${carriers[0].version} 无法覆盖已到 v43 的老库`);
  assert.equal(carriers[0].guard, undefined, "补索引的迁移不得带 guard（IF NOT EXISTS 已幂等）");
});

test("全新库：SCHEMA_SQL 建出 (kind, created_at) 索引且 EXPLAIN 命中", async () => {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  await runMigrations(db as unknown as Database);
  // 复刻 db.ts:131 前 ensureDefaults 的补列（见 tests/migrations-expiry.test.ts 同款说明）
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);

  assert.ok(indexNames(db, "stat_events").includes(INDEX_NAME), "新库缺少复合索引");
  assert.deepEqual(
    indexColumns(db, INDEX_NAME),
    ["kind", "created_at"],
    "索引列序必须为 kind, created_at"
  );

  const plan = planText(db, KIND_TIME_QUERY);
  assert.match(plan, new RegExp(INDEX_NAME), `未按 kind+created_at 走索引：\n${plan}`);
  assert.match(plan, /created_at>/, `created_at 范围未进入 SEARCH 条件：\n${plan}`);
  db.close();
});

test("已有库迁移：v43 老库缺该索引时应用 v44 补齐，重复运行幂等", async () => {
  // 模拟已到 v43 但尚无新索引的库：从 SCHEMA_SQL 去掉新索引定义，
  // 再把 v1..v43 记为已应用（与线上 schema_migrations 对齐）。
  const legacy = SCHEMA_SQL.replace(new RegExp(`^.*${INDEX_NAME}.*\\r?\\n`, "im"), "");
  assert.notEqual(legacy, SCHEMA_SQL, "应能从 SCHEMA_SQL 中摘除新索引以模拟老库");
  const db = openDatabase(":memory:");
  db.raw.exec(legacy);
  db.raw.exec(
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`
  );
  for (let version = 1; version <= 43; version++) {
    db.run(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`, [
      version,
      "legacy",
      "2026-12-22 00:00:00",
    ]);
  }
  assert.equal(
    indexNames(db, "stat_events").includes(INDEX_NAME),
    false,
    "模拟老库初始不应有该索引"
  );

  const first = await runMigrations(db as unknown as Database);
  // v43 老库需补齐其后所有已发布迁移：v44 补索引、v45 建 comment_links、v46 补列、v47 回填、v48 订阅偏好
  assert.deepEqual(first.applied, [44, 45, 46, 47, 48], "老库必须应用 v44、v45、v46、v47 与 v48");
  assert.ok(indexNames(db, "stat_events").includes(INDEX_NAME), "迁移后老库应有复合索引");
  assert.deepEqual(indexColumns(db, INDEX_NAME), ["kind", "created_at"]);
  const plan = planText(db, KIND_TIME_QUERY);
  assert.match(plan, new RegExp(INDEX_NAME), `老库迁移后 EXPLAIN 未命中：\n${plan}`);

  const second = await runMigrations(db as unknown as Database);
  assert.deepEqual(second.applied, [], "二次执行 runMigrations 必须幂等");
  db.close();
});

/* PERF-A：rankPosts 窗口聚合覆盖索引（全部新增断言，不放宽旧断言） */
const RANK_WINDOW_INDEX = "idx_clicks_rank_window";
const RANK_WINDOW_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_clicks_rank_window ON link_clicks\s*\(\s*created_at\s*,\s*post_id\s*,\s*is_clean\s*\)/i;

test("PERF-A：新库建出 idx_clicks_rank_window 且 rankPosts 窗口聚合走覆盖索引范围检索，无全扫", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  assert.match(
    schemaSrc,
    RANK_WINDOW_INDEX_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_clicks_rank_window"
  );

  // 从 queries.ts 抽出 rankPosts 的真实窗口聚合 SQL，防止测试与生产查询漂移
  const queriesSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "queries.ts"), "utf8");
  const subquery =
    /SELECT post_id,\s*COUNT\(\*\) AS window_clicks,\s*SUM\(CASE WHEN is_clean = 1 THEN 1 ELSE 0 END\) AS window_clicks_clean\s*FROM link_clicks INDEXED BY idx_clicks_rank_window\s*WHERE created_at >= \?\s*GROUP BY post_id/i.exec(
      queriesSrc
    )?.[0];
  assert.ok(subquery, "queries.ts 中找不到 rankPosts 窗口聚合 SQL");

  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  await runMigrations(db as unknown as Database);
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);
  // 幂等：开机必执行段重复执行不得报错
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);

  assert.ok(indexNames(db, "link_clicks").includes(RANK_WINDOW_INDEX), "新库缺少覆盖索引");
  assert.deepEqual(
    indexColumns(db, RANK_WINDOW_INDEX),
    ["created_at", "post_id", "is_clean"],
    "索引列序必须为 created_at, post_id, is_clean"
  );

  const insertSql =
    "INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, 1, ?, ?)";
  for (let i = 0; i < 20_000; i++) {
    // 模拟真实 1h/3h/6h 窄窗口：仅 100 行落在窗口内，其余为历史行
    const createdAt =
      i < 100 ? "2026-12-24 12:00:00" : `2026-01-${String(1 + (i % 28)).padStart(2, "0")} 00:00:00`;
    db.run(insertSql, [1 + (i % 5000), createdAt, i % 2]);
  }
  // 生产不跑 ANALYZE：不得依赖 sqlite_stat1，必须是 INDEXED BY 自身稳定命中覆盖索引
  const plan = planText(db, `EXPLAIN QUERY PLAN ${subquery.replace("?", "'2026-12-24 12:00:00'")}`);
  assert.match(
    plan,
    /SEARCH link_clicks USING COVERING INDEX idx_clicks_rank_window \(created_at>\?\)/,
    `rankPosts 窗口聚合未按 created_at 走覆盖索引：\n${plan}`
  );
  assert.doesNotMatch(plan, /SCAN link_clicks\b/, `不得全表/全索引扫描 link_clicks：\n${plan}`);
  assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/, `聚合不应触发排序：\n${plan}`);
  // 说明：created_at 是范围前缀，SQLite 无法直接按 post_id 分组序读取，
  // 因此 GROUP BY 本身仍需 TEMP B-TREE FOR GROUP BY；覆盖索引消除的是全扫与回表。
  db.close();
});

/* PERF-B：价格排序表达式索引 + v38 半状态库漏索引兜底（全部新增断言，不放宽旧断言） */
const PRICE_ASC_INDEX = "idx_posts_price_asc";
const PRICE_DESC_INDEX = "idx_posts_price_desc";
const PRICE_ASC_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_posts_price_asc ON posts\s*\(\s*status\s*,\s*is_pinned DESC\s*,\s*\(CASE WHEN price IS NULL THEN 1 ELSE 0 END\)\s*,\s*price\s*,\s*monetizable DESC\s*,\s*published_at DESC\s*,\s*id DESC\s*\)/i;
const PRICE_DESC_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_posts_price_desc ON posts\s*\(\s*status\s*,\s*is_pinned DESC\s*,\s*\(CASE WHEN price IS NULL THEN 1 ELSE 0 END\)\s*,\s*price DESC\s*,\s*monetizable DESC\s*,\s*published_at DESC\s*,\s*id DESC\s*\)/i;
const LOGIN_PURPOSE_INDEX = "idx_login_codes_purpose";
const LOGIN_PURPOSE_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_login_codes_purpose ON login_codes\s*\(\s*email\s*,\s*purpose\s*,\s*used\s*,\s*expires_at\s*\)/i;

function buildDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  return db;
}

// 与 listPosts 的 priceAsc/priceDesc 同形（WHERE p.status='published' + postOrderBy 全键），
// ORDER BY 里的表达式必须与索引定义逐字一致（仅表名前缀差异），否则表达式索引无法命中。
const PRICE_ASC_QUERY = `EXPLAIN QUERY PLAN
  SELECT p.id, p.title FROM posts p
  WHERE p.status = 'published'
  ORDER BY p.is_pinned DESC, CASE WHEN p.price IS NULL THEN 1 ELSE 0 END ASC, p.price ASC, p.monetizable DESC, p.published_at DESC, p.id DESC
  LIMIT 20 OFFSET 0`;
const PRICE_DESC_QUERY = PRICE_ASC_QUERY.replace("p.price ASC", "p.price DESC");

test("PERF-B：新库建出两条价格排序表达式索引且 priceAsc/priceDesc 走索引排序、无 TEMP B-TREE", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  assert.match(schemaSrc, PRICE_ASC_INDEX_DEF, "POST_DEFAULTS_INDEX_SQL 缺少 idx_posts_price_asc");
  assert.match(
    schemaSrc,
    PRICE_DESC_INDEX_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_posts_price_desc"
  );

  // 防止测试与生产查询漂移：queries.ts 的 PRICE_ORDER 必须仍是这两个表达式
  const queriesSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "queries.ts"), "utf8");
  assert.match(
    queriesSrc,
    /priceAsc:\s*`CASE WHEN p\.price IS NULL THEN 1 ELSE 0 END ASC, p\.price ASC`/,
    "queries.ts 的 priceAsc 排序键已变更，索引与测试需同步"
  );
  assert.match(
    queriesSrc,
    /priceDesc:\s*`CASE WHEN p\.price IS NULL THEN 1 ELSE 0 END ASC, p\.price DESC`/,
    "queries.ts 的 priceDesc 排序键已变更，索引与测试需同步"
  );

  const db = buildDb();
  await runMigrations(db as unknown as Database);
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);

  assert.ok(indexNames(db, "posts").includes(PRICE_ASC_INDEX), "新库缺少 idx_posts_price_asc");
  assert.ok(indexNames(db, "posts").includes(PRICE_DESC_INDEX), "新库缺少 idx_posts_price_desc");

  const planAsc = planText(db, PRICE_ASC_QUERY);
  assert.match(
    planAsc,
    new RegExp(`USING INDEX ${PRICE_ASC_INDEX}`),
    `priceAsc 未走表达式索引：\n${planAsc}`
  );
  assert.doesNotMatch(planAsc, /SCAN posts\b/, `priceAsc 不得全表/全索引扫描：\n${planAsc}`);
  assert.doesNotMatch(
    planAsc,
    /USE TEMP B-TREE FOR ORDER BY/,
    `priceAsc 排序不应触发 TEMP B-TREE：\n${planAsc}`
  );

  const planDesc = planText(db, PRICE_DESC_QUERY);
  assert.match(
    planDesc,
    new RegExp(`USING INDEX ${PRICE_DESC_INDEX}`),
    `priceDesc 未走表达式索引：\n${planDesc}`
  );
  assert.doesNotMatch(planDesc, /SCAN posts\b/, `priceDesc 不得全表/全索引扫描：\n${planDesc}`);
  assert.doesNotMatch(
    planDesc,
    /USE TEMP B-TREE FOR ORDER BY/,
    `priceDesc 排序不应触发 TEMP B-TREE：\n${planDesc}`
  );
  db.close();
});

test("PERF-B：v38 guard 命中的半状态老库漏建 idx_login_codes_purpose，由 POST_DEFAULTS_INDEX_SQL 兜底", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  assert.match(
    schemaSrc,
    LOGIN_PURPOSE_INDEX_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_login_codes_purpose"
  );

  // 路径一：全新库。SCHEMA_SQL 的 login_codes 没有 purpose 列，v38 guard 不命中，
  // 由迁移本身建索引（回归保护：本兜底不得取代迁移）。
  const fresh = buildDb();
  await runMigrations(fresh as unknown as Database);
  assert.ok(
    indexNames(fresh, "login_codes").includes(LOGIN_PURPOSE_INDEX),
    "全新库迁移后应有 idx_login_codes_purpose"
  );
  fresh.close();

  // 路径二：半状态老库。等价于「purpose 列已存在但 v38 记录已应用」：无论 guard 命中
  // 还是迁移中断在 ALTER 之后、CREATE INDEX 之前，schema_migrations 已记 v38 →
  // 再跑 runMigrations 永远不会再建该索引。用全新库跑完迁移后摘除索引来模拟该状态。
  const legacy = buildDb();
  await runMigrations(legacy as unknown as Database);
  legacy.run("DROP INDEX idx_login_codes_purpose");
  const second = await runMigrations(legacy as unknown as Database);
  assert.deepEqual(second.applied, [], "迁移已全部应用，半状态库无法靠 runMigrations 自愈");
  assert.equal(
    indexNames(legacy, "login_codes").includes(LOGIN_PURPOSE_INDEX),
    false,
    "半状态库在 runMigrations 后仍不应有该索引（证明迁移路径确实补不上）"
  );

  legacy.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  legacy.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  legacy.raw.exec(POST_DEFAULTS_INDEX_SQL);
  assert.ok(
    indexNames(legacy, "login_codes").includes(LOGIN_PURPOSE_INDEX),
    "半状态库经 POST_DEFAULTS_INDEX_SQL 重跑后应有 idx_login_codes_purpose"
  );
  assert.deepEqual(
    indexColumns(legacy, LOGIN_PURPOSE_INDEX),
    ["email", "purpose", "used", "expires_at"],
    "索引列序必须为 email, purpose, used, expires_at"
  );
  legacy.close();
});

/* PERF-C：相似帖召回 idx_posts_source 重建 + 平台下拉 idx_posts_status_platform
 * （2026-12-31 生产 50 万行慢查询治理；全部为新增断言，不放宽旧断言）。
 * queries.ts 的 DISTINCT platform 本次未改写 SQL：本机建库验证规划器已自动改选
 * idx_posts_status_platform，故这里同时守住「索引存在 + EXPLAIN 命中 + 无 TEMP B-TREE」，
 * 防止未来索引定义漂移让 DISTINCT 静默退回 TEMP B-TREE。 */
const SOURCE_INDEX_REBUILD_DEF =
  /DROP INDEX IF EXISTS idx_posts_source;\s*CREATE INDEX IF NOT EXISTS idx_posts_source ON posts\s*\(\s*source_name\s*,\s*status\s*,\s*id DESC\s*\)/i;
const STATUS_PLATFORM_INDEX = "idx_posts_status_platform";
const STATUS_PLATFORM_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_posts_status_platform ON posts\s*\(\s*status\s*,\s*platform\s*\)/i;
const PARTIAL_PLATFORM_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_posts_platform ON posts\s*\(\s*platform\s*\)\s*WHERE status = 'published' AND platform <> ''/i;

const DISTINCT_PLATFORM_QUERY = `EXPLAIN QUERY PLAN
  SELECT DISTINCT platform FROM posts
  WHERE status = 'published' AND platform <> ''
  ORDER BY platform ASC LIMIT 50`;
// 与 getSourcePostTitles 同形（WHERE source_name=? AND status='published' ORDER BY id DESC LIMIT ?）
const SIMILAR_TITLES_QUERY = `EXPLAIN QUERY PLAN
  SELECT title FROM posts WHERE source_name = '源0' AND status = 'published'
  ORDER BY id DESC LIMIT 800`;

async function buildReadyDb(): Promise<SqlJsCompat> {
  const db = buildDb();
  await runMigrations(db as unknown as Database);
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);
  return db;
}

function seedPosts(db: SqlJsCompat, count: number) {
  db.run("INSERT INTO channels (slug, name, prefix, color) VALUES ('c1', '频道1', '[1]', '#000')");
  for (let i = 0; i < count; i++) {
    db.run(
      "INSERT INTO posts (channel_id, title, platform, source_name, status, published_at, created_at) VALUES (1, ?, ?, ?, 'published', '2026-12-30 00:00:00', '2026-12-30 00:00:00')",
      [`帖${i}`, i % 5 === 0 ? "jd" : "tb", `源${i % 50}`]
    );
  }
}

test("PERF-C：新库建出 idx_posts_status_platform 且平台下拉 DISTINCT 走它、无 TEMP B-TREE", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  assert.match(
    schemaSrc,
    STATUS_PLATFORM_INDEX_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_posts_status_platform"
  );
  // 新索引是给 DISTINCT 兜底的全量索引；原部分索引必须保留（平台筛选等值路径仍靠它免回表）
  assert.match(
    schemaSrc,
    PARTIAL_PLATFORM_INDEX_DEF,
    "idx_posts_status_platform 不得取代部分索引 idx_posts_platform"
  );

  const db = await buildReadyDb();
  seedPosts(db, 2000);

  assert.ok(
    indexNames(db, "posts").includes(STATUS_PLATFORM_INDEX),
    "新库缺少 idx_posts_status_platform"
  );
  assert.ok(
    indexNames(db, "posts").includes("idx_posts_platform"),
    "部分索引 idx_posts_platform 必须保留"
  );
  assert.deepEqual(
    indexColumns(db, STATUS_PLATFORM_INDEX),
    ["status", "platform"],
    "索引列序必须为 status, platform"
  );

  const plan = planText(db, DISTINCT_PLATFORM_QUERY);
  assert.match(
    plan,
    /SEARCH posts USING COVERING INDEX idx_posts_status_platform \(status=\?\)/,
    `平台下拉 DISTINCT 未走 idx_posts_status_platform：\n${plan}`
  );
  assert.doesNotMatch(plan, /USE TEMP B-TREE/, `DISTINCT 不得触发 TEMP B-TREE：\n${plan}`);
  assert.doesNotMatch(plan, /SCAN posts\b/, `平台下拉 DISTINCT 不得全表/全索引扫描：\n${plan}`);
  db.close();
});

test("PERF-C：idx_posts_source 重建为 (source_name, status, id DESC) 且相似帖召回走它", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  // 必须是 DROP+CREATE：同名索引列序变了，仅 IF NOT EXISTS 会保留旧 (source_name, id DESC) 定义永不升级
  assert.match(
    schemaSrc,
    SOURCE_INDEX_REBUILD_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_posts_source 的 DROP+CREATE 重建"
  );

  const db = await buildReadyDb();
  seedPosts(db, 2000);
  // 幂等复跑：DROP+CREATE 重复执行不得报错（生产每次启动都跑本段）
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);

  assert.ok(indexNames(db, "posts").includes("idx_posts_source"), "重建后缺少 idx_posts_source");
  assert.deepEqual(
    indexColumns(db, "idx_posts_source"),
    ["source_name", "status", "id"],
    "重建后索引列序必须为 source_name, status, id DESC"
  );

  const plan = planText(db, SIMILAR_TITLES_QUERY);
  assert.match(
    plan,
    /SEARCH posts USING INDEX idx_posts_source \(source_name=\? AND status=\?\)/,
    `相似帖召回未走重建后的 idx_posts_source：\n${plan}`
  );
  assert.doesNotMatch(plan, /USE TEMP B-TREE/, `相似帖召回不得触发 TEMP B-TREE：\n${plan}`);
  db.close();
});

/* PERF-D：listPosts count 半连接改写的守卫（2026-12-31 Validator BLOCK 的教训：
 * COUNT 改写此前无任何测试守卫，带 slug 时外层 c.slug 无法解析导致频道页 500）。
 * 语义红线：count 与原 INNER JOIN 口径完全一致（无 slug / 有 slug / 孤儿帖三种情况）。 */
const PERF_D_SLUG_SUBQUERY_DEF =
  /AND EXISTS \(SELECT 1 FROM channels c WHERE c\.id = p\.channel_id AND c\.slug = \?\)/;
const PERF_D_COUNT_TEMPLATE = /SELECT COUNT\(\*\) AS c FROM posts p \$\{whereSql\}\s*\$\{/;

test("PERF-D：COUNT SQL 文本契约——slug 只允许存在于 EXISTS 子查询内，外层不得出现 c.slug", () => {
  const queriesSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "queries.ts"), "utf8");
  // slug 过滤锚定在 EXISTS 子查询里
  assert.match(
    queriesSrc,
    PERF_D_SLUG_SUBQUERY_DEF,
    "count 的 slug 过滤必须写成 EXISTS (SELECT 1 FROM channels c WHERE c.id = p.channel_id AND c.slug = ?)"
  );
  // count 模板 FROM posts p 后直接接 ${whereSql}，不得再拼 slugFilter（外层无 channels 别名，
  // c.slug 会报 no such column，且会出现 2 个占位符只绑 1 个参数）
  assert.match(
    queriesSrc,
    PERF_D_COUNT_TEMPLATE,
    "count 模板结构漂移，请人工核对 slug 是否仍在 EXISTS 子查询内"
  );
  assert.doesNotMatch(
    queriesSrc,
    /SELECT COUNT\(\*\) AS c FROM posts p \$\{whereSql\}\$\{slugFilter\}/,
    "count 查询不得携带 slugFilter（外层 c.slug 无法解析，且 slug 占位符会重复绑定）"
  );
  // items 查询仍由 JOIN 承载 slug 过滤（FEED_SELECT 需要 c.* 列）
  assert.match(
    queriesSrc,
    /\$\{FEED_SELECT\} \$\{whereSql\}\$\{slugFilter\}/,
    "items 查询的 slug 过滤（FEED_SELECT 后拼接 slugFilter）不得被移除"
  );
});

test("PERF-D：带 slug 的 listPosts 真实跑通，count 与旧 INNER JOIN 口径一致（含孤儿帖）", async () => {
  // 与 queries.test.ts 同款隔离：DB_PATH 指向 tmp 独立库，不写真实数据库。
  // 测试体里改 process.env.DB_PATH 必须在 finally 恢复——node --test 的 TS 文件在同进程
  // 顺序执行且共享模块注册表，env 残留会让同进程后跑的文件（如经 migrations-expiry
  // 挂入的 delete-post-fingerprint）freshDb 的 rm+reopen 全部落在本文件的 tmp 路径上，
  // 旧数据「复活」假红（2026-12-31 CI 实测 deletePost 指纹两例连续红）。
  const prevDbPath = process.env.DB_PATH;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-perf-d-"));
  process.env.DB_PATH = path.join(tmpDir, "test.db");
  const dbm = await import("../src/lib/db.ts");
  const queries = await import("../src/lib/queries.ts");
  try {
    // 造数：频道 c1 三条已发布、频道 c2 两条已发布、channel_id=999 孤儿帖一条（两条口径都会排除）
    const c1 = await dbm.insert(
      "INSERT INTO channels (slug, name, prefix, color) VALUES ('c1', '频道1', '[1]', '#000000')"
    );
    const c2 = await dbm.insert(
      "INSERT INTO channels (slug, name, prefix, color) VALUES ('c2', '频道2', '[2]', '#111111')"
    );
    const insertPost = (channelId: number, n: number) =>
      dbm.insert(
        `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
           is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
         VALUES (?, ?, '', 'perf-d', ?, '', 'published', 0, 0, 0, 0, '2026-12-31 00:00:00', ?, '2026-12-31 00:00:00')`,
        [channelId, `帖${n}`, `https://example.com/pd${n}`, `fp-pd-${n}`]
      );
    for (let n = 1; n <= 3; n++) await insertPost(c1, n);
    for (let n = 4; n <= 5; n++) await insertPost(c2, n);
    await insertPost(999, 6);

    // ① 带 slug：必须真实跑通（回归 2026-12-31 的 no such column: c.slug / 占位符数量错配）
    const bySlug = await queries.listPosts({ slug: "c1" });
    assert.equal(bySlug.total, 3, "slug=c1 的 count 应只含 c1 的三条");
    const bySlug2 = await queries.listPosts({ slug: "c2" });
    assert.equal(bySlug2.total, 2, "slug=c2 的 count 应只含 c2 的两条");
    // ② 无 slug：孤儿帖不计入
    const all = await queries.listPosts({});
    assert.equal(all.total, 5, "无 slug 的 count 应排除孤儿帖（3+2，不含 channel_id=999）");
    // ③ 与旧 INNER JOIN 口径逐项对照
    const oldJoin = async (sql: string, p: unknown[] = []) =>
      Number((await dbm.one<{ c: number }>(sql, p))?.c ?? 0);
    assert.equal(
      await oldJoin(
        "SELECT COUNT(*) AS c FROM posts p JOIN channels c ON c.id = p.channel_id WHERE p.status = 'published' AND c.slug = 'c1'"
      ),
      bySlug.total,
      "有 slug：EXISTS 与旧 INNER JOIN 口径不一致"
    );
    assert.equal(
      await oldJoin(
        "SELECT COUNT(*) AS c FROM posts p JOIN channels c ON c.id = p.channel_id WHERE p.status = 'published'"
      ),
      all.total,
      "无 slug：EXISTS 与旧 INNER JOIN 口径不一致（孤儿帖处理漂移）"
    );
    assert.equal(bySlug.items.length, 3, "items 也应只含 c1 的帖子");
  } finally {
    await dbm.closeStore();
    // 恢复进入本测试前的 DB_PATH：不恢复会让同进程后跑的测试文件拿到已删除的 tmp 路径
    process.env.DB_PATH = prevDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* PERF-E：suggest 词典变化探测不走全表 COUNT（2026-12-31 漏点扫描 C1）。
 * /api/suggest 每次请求（词典 10 分钟缓存之外）都会为「新增 ≥50 条则重建」启发式跑一次
 * 计数；posts 是 INTEGER PRIMARY KEY (rowid)，MAX(id) 是 O(1)，COUNT(*) 在 50 万行上
 * 是全表扫（~数百 ms）。该值只作变化探测，MAX(id) 前进 ≥50 等价于新增 ≥50 条。 */
const PERF_E_SUGGEST_SRC = path.join(ROOT, "src", "lib", "suggest.ts");
const PERF_E_COUNT_FULL_SCAN = /SELECT\s+COUNT\(\*\)\s+AS\s+c\s+FROM\s+posts\b/i;
const PERF_E_MAX_ID_PROBE = /SELECT\s+COALESCE\(MAX\(id\),\s*0\)\s+AS\s+c\s+FROM\s+posts\b/i;

test("PERF-E：suggest 词典探测不再用全表 COUNT(*)，改用 MAX(id) O(1) 探测", () => {
  const src = fs.readFileSync(PERF_E_SUGGEST_SRC, "utf8");
  assert.doesNotMatch(
    src,
    PERF_E_COUNT_FULL_SCAN,
    "suggest.ts 不得再对 posts 跑全表 COUNT(*)（词典变化探测改走 MAX(id)）"
  );
  assert.match(
    src,
    PERF_E_MAX_ID_PROBE,
    "suggest.ts 应含 SELECT COALESCE(MAX(id), 0) AS c FROM posts 的 O(1) 探测"
  );
});

/* ---------------- 2027-01-01 慢查询治理（全部新增断言，不放宽旧断言） ---------------- */

/**
 * 隔离 tmp 库（与 PERF-D 同款）：DB_PATH 指向 os.tmpdir() 独立库，测试体结束后在 finally
 * 关库并恢复 process.env.DB_PATH（node:test 同进程多文件共享 env，经验 177），最后清 tmp。
 */
async function withTempStore<T>(
  prefix: string,
  fn: (dbm: typeof import("../src/lib/db.ts")) => Promise<T>
): Promise<T> {
  const prevDbPath = process.env.DB_PATH;
  const prevSeedDemo = process.env.SEED_DEMO;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.DB_PATH = path.join(tmpDir, "test.db");
  delete process.env.SEED_DEMO;
  const dbm = await import("../src/lib/db.ts");
  try {
    return await fn(dbm);
  } finally {
    await dbm.closeStore();
    if (prevDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDbPath;
    if (prevSeedDemo === undefined) delete process.env.SEED_DEMO;
    else process.env.SEED_DEMO = prevSeedDemo;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/* PERF-F：suggestNames 的 posts 分支补 status = 'published'，让逐字联想的平台名走覆盖索引
 * SEARCH（旧计划 SCAN posts）。SQL 直接从 suggest.ts 源码抽取，防测试与生产漂移。 */
const PERF_F_SQL =
  /SELECT name FROM channels WHERE is_active = 1\s+UNION\s+SELECT DISTINCT platform FROM posts[\s\S]*?LIMIT 60/;

test("PERF-F：suggestNames 的 posts 分支带 status='published'，EXPLAIN 走覆盖索引 SEARCH、不再 SCAN posts", async () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "lib", "suggest.ts"), "utf8");
  const sql = PERF_F_SQL.exec(src)?.[0];
  assert.ok(sql, "suggest.ts 中找不到 suggestNames 的 UNION SQL");
  assert.match(
    sql,
    /WHERE platform <> '' AND status = 'published'/,
    "posts 分支必须带 status = 'published'（对齐部分索引 idx_posts_platform 的 WHERE）"
  );

  const db = await buildReadyDb();
  seedPosts(db, 2000);

  const plan = planText(db, `EXPLAIN QUERY PLAN ${sql}`);
  // 本机 SQLite 3.53.4 实测：表上同时存在 PERF-C 的全量覆盖索引 idx_posts_status_platform
  // (status, platform)，规划器对「status=? + DISTINCT platform」优先选它（SEARCH ... USING
  // COVERING INDEX idx_posts_status_platform (status=?)），而非部分索引 idx_posts_platform；
  // 两者都把旧计划的 SCAN posts + TEMP B-TREE FOR DISTINCT 升级成 SEARCH 覆盖索引扫描，
  // 所以断言「二者之一命中」，真正的红线是「不再 SCAN posts、不再 TEMP B-TREE DISTINCT」。
  assert.match(
    plan,
    /SEARCH posts USING COVERING INDEX idx_posts_(?:status_platform|platform) \(status=\?\)/,
    `suggestNames 的 posts 分支未走 status=? 的覆盖索引 SEARCH：\n${plan}`
  );
  assert.doesNotMatch(plan, /SCAN posts\b/, `suggestNames 不得再全表/全索引扫描 posts：\n${plan}`);
  assert.doesNotMatch(
    plan,
    /USE TEMP B-TREE FOR DISTINCT/,
    `DISTINCT platform 不应再触发 TEMP B-TREE：\n${plan}`
  );

  // 可证伪点：去掉 status 过滤（改动前的旧 SQL）在同一库上必须退回 SCAN posts
  const legacySql = sql.replace(/ AND status = 'published'/, "");
  assert.notEqual(legacySql, sql, "旧 SQL 构造失败");
  const legacyPlan = planText(db, `EXPLAIN QUERY PLAN ${legacySql}`);
  assert.match(
    legacyPlan,
    /SCAN posts\b/,
    `旧 SQL（无 status 过滤）应复现 SCAN posts：\n${legacyPlan}`
  );
  db.close();
});

/* PERF-G：searchCommentsAndActivities 的评论 LIKE 查询（生产 comments 84,604 行，每次搜索页
 * ~586ms）改走 idx_comments_status_time(status, created_at DESC, id DESC)：status 等值进入
 * SEARCH 条件，ORDER BY created_at DESC, id DESC 与索引序一致免排序。 */
const COMMENTS_STATUS_TIME_INDEX = "idx_comments_status_time";
const COMMENTS_STATUS_TIME_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_comments_status_time ON comments\s*\(\s*status\s*,\s*created_at DESC\s*,\s*id DESC\s*\)/i;

test("PERF-G：新库建出 idx_comments_status_time，searchCommentsAndActivities 的评论 LIKE 查询走它且免排序", async () => {
  const schemaSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "schema.ts"), "utf8");
  assert.match(
    schemaSrc,
    COMMENTS_STATUS_TIME_INDEX_DEF,
    "POST_DEFAULTS_INDEX_SQL 缺少 idx_comments_status_time"
  );

  // 从 queries.ts 抽取评论查询真实 SQL（防漂移）；TS 源码里 ESCAPE '\\' 运行时是单个反斜杠
  const queriesSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "queries.ts"), "utf8");
  const raw =
    /SELECT cm\.id, cm\.post_id, cm\.author, cm\.content, cm\.created_at, p\.title AS post_title[\s\S]*?ORDER BY cm\.created_at DESC, cm\.id DESC LIMIT \?/.exec(
      queriesSrc
    )?.[0];
  assert.ok(raw, "queries.ts 中找不到 searchCommentsAndActivities 的评论查询 SQL");
  const sql = raw.replace(/\\\\/g, "\\").replace("LIMIT ?", "LIMIT 20").replace(/\?/g, "'%元%'");

  const db = await buildReadyDb();
  // 幂等复跑（生产每次启动都执行 POST_DEFAULTS_INDEX_SQL）
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);
  assert.ok(
    indexNames(db, "comments").includes(COMMENTS_STATUS_TIME_INDEX),
    "新库缺少 idx_comments_status_time"
  );
  assert.deepEqual(
    indexColumns(db, COMMENTS_STATUS_TIME_INDEX),
    ["status", "created_at", "id"],
    "索引列序必须为 status, created_at DESC, id DESC"
  );
  // 既有评论索引必须保留（不替换）
  for (const name of ["idx_comments_post", "idx_comments_status"]) {
    assert.ok(indexNames(db, "comments").includes(name), `既有索引 ${name} 不得被替换`);
  }

  seedPosts(db, 200);
  for (let i = 0; i < 50; i++) {
    db.run(
      `INSERT INTO comments (post_id, author, content, status, created_at)
       VALUES (?, '甲', ?, ?, ?)`,
      [
        1 + (i % 200),
        i % 5 === 0 ? "这条评论提到元宝红包" : "普通评论内容",
        i % 7 === 0 ? "pending" : "published",
        `2026-12-30 00:00:${String(i % 60).padStart(2, "0")}`,
      ]
    );
  }

  const plan = planText(db, `EXPLAIN QUERY PLAN ${sql}`);
  assert.match(
    plan,
    /SEARCH cm USING INDEX idx_comments_status_time \(status=\?\)/,
    `评论 LIKE 查询未走 idx_comments_status_time：\n${plan}`
  );
  assert.doesNotMatch(plan, /SCAN cm\b/, `评论查询不得全表/全索引扫描 comments：\n${plan}`);
  assert.doesNotMatch(
    plan,
    /USE TEMP B-TREE FOR ORDER BY/,
    `ORDER BY created_at DESC, id DESC 不应再触发 TEMP B-TREE：\n${plan}`
  );
  db.close();
});

/* PERF-H：searchByFts 单查询——items 查询 SELECT 列表附加 COUNT(*) OVER () AS __total，
 * 同一次 FTS MATCH + matchinfo 同时带回分页行与候选集命中数（生产实测 q=元：
 * total 1.29s + items 1.26s 同一 FTS 扫描做了两遍）；只有当前页为空时才回退 COUNT。 */
test("PERF-H：searchByFts 源码为单查询窗口计数（items 查询带 COUNT(*) OVER ()，不再无条件双跑 FTS）", () => {
  const queriesSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "queries.ts"), "utf8");
  assert.match(
    queriesSrc,
    /FEED_SELECT|feedSelect\("COUNT\(\*\) OVER \(\) AS __total,"\)/,
    "queries.ts 结构漂移"
  );
  assert.match(
    queriesSrc,
    /const FTS_FEED_SELECT = feedSelect\("COUNT\(\*\) OVER \(\) AS __total,"\);/,
    "FTS_FEED_SELECT 应通过 feedSelect 给 items 查询附加窗口计数列 __total"
  );
  assert.match(
    queriesSrc,
    /\$\{FTS_HITS_CTE\}\s+\$\{FTS_FEED_SELECT\}[\s\S]{0,200}JOIN hits ON hits\.docid = p\.id[\s\S]{0,200}ORDER BY \$\{postOrderBy\(sort, true\)\}[\s\S]{0,80}LIMIT \? OFFSET \?/,
    "searchByFts 的 items 查询应使用 FTS_FEED_SELECT + 原 ORDER BY / LIMIT OFFSET"
  );
});

test("PERF-H：searchByFts 固定夹具——items/total 正确、空页回退 total 正确、过期与状态过滤语义不变", async () => {
  await withTempStore("zhxb-perf-fts-", async (dbm) => {
    const queries = await import("../src/lib/queries.ts");
    const { buildMatchQuery } = await import("../src/lib/fts.ts");
    const channelId = await dbm.insert(
      "INSERT INTO channels (slug, name, prefix, color) VALUES ('fts-c', '全文频道', '[F]', '#000000')"
    );
    const at = "2026-12-31 00:00:00";
    const addPost = (
      title: string,
      extra: { status?: string; expiresAt?: string; conf?: number; invalid?: number } = {}
    ) =>
      dbm.insert(
        `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
           is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at,
           expires_at, expiry_confidence, invalid_score)
         VALUES (?, ?, '同正文', 'perf-fts', ?, '', ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
        [
          channelId,
          title,
          `https://example.com/perf-fts/${encodeURIComponent(title)}`,
          extra.status ?? "published",
          at,
          `fp-perf-fts-${title}`,
          at,
          extra.expiresAt ?? "",
          extra.conf ?? 0,
          extra.invalid ?? 0,
        ]
      );

    // 固定夹具：命中词「青柠」；命中标题等长（5 字）且正文/平台相同 → BM25 分相同，
    // 同分时按 p.id DESC 稳定排序，可精确断言分页切片。
    const live1 = await addPost("青柠好价一");
    const live2 = await addPost("青柠好价二");
    const live3 = await addPost("青柠好价三");
    const expiredLow = await addPost("青柠好价四", { expiresAt: "2020-01-01 00:00:00", conf: 1 });
    const expiredHigh = await addPost("青柠好价五", { expiresAt: "2020-01-01 00:00:00", conf: 2 });
    const invalidHigh = await addPost("青柠好价六", { invalid: INVALID_HIDE_SCORE });
    const draft = await addPost("青柠好价七", { status: "draft" });
    await addPost("无关帖子内容");

    const match = buildMatchQuery("青柠");
    assert.ok(match, "「青柠」应能构建出合法 MATCH 表达式");
    const liveCutoff = "2026-12-31 00:00:00";
    // live 口径：高置信过期(conf=2) 与 invalid_score≥阈值隐藏；低置信过期(conf=1) 仍展示
    const liveIds = [live1, live2, live3, expiredLow].sort((a, b) => b - a);
    const allIds = [live1, live2, live3, expiredLow, expiredHigh, invalidHigh].sort(
      (a, b) => b - a
    );

    // ① 有行页：total 由窗口计数带回，items 与 total 同口径
    const p1 = await queries.searchByFts(match, 1, 2, "latest", liveCutoff);
    assert.equal(p1.total, 4, "live 口径 total 应为 4（3 条正常 + 1 条低置信过期）");
    assert.deepEqual(
      p1.items.map((it) => it.id),
      liveIds.slice(0, 2),
      "第 1 页排序应与 postOrderBy(sort, true) 一致（同分按 id DESC）"
    );
    assert.equal(
      Object.hasOwn(p1.items[0] ?? {}, "__total"),
      false,
      "窗口计数列 __total 不得泄漏进返回的 FeedPost 行"
    );

    const p2 = await queries.searchByFts(match, 2, 2, "latest", liveCutoff);
    assert.equal(p2.total, 4, "第 2 页 total 仍为 4");
    assert.deepEqual(
      p2.items.map((it) => it.id),
      liveIds.slice(2, 4),
      "第 2 页应补齐剩余候选"
    );

    // ② 空页（OFFSET 超出候选集）：没有行可带回窗口计数 → 回退 COUNT 分支，total 仍须正确
    const p3 = await queries.searchByFts(match, 3, 2, "latest", liveCutoff);
    assert.equal(p3.items.length, 0, "第 3 页应为空");
    assert.equal(p3.total, 4, "空页回退 COUNT 后 total 仍为 4");
    const p99 = await queries.searchByFts(match, 99, 2, "latest", liveCutoff);
    assert.equal(p99.items.length, 0);
    assert.equal(p99.total, 4, "深页空页回退后 total 仍为 4");

    // ③ includeExpired（liveCutoff=""）：高置信过期与自动失效帖放开，草稿仍排除
    const all = await queries.searchByFts(match, 1, 10, "latest", "");
    assert.equal(all.total, 6, "includeExpired 口径 total 应为 6");
    assert.deepEqual(
      all.items.map((it) => it.id),
      allIds,
      "includeExpired 口径排序同为 id DESC"
    );
    assert.equal(
      all.items.some((it) => it.id === draft),
      false,
      "草稿帖任何口径都不得进入结果"
    );
    assert.equal(
      all.items.some((it) => it.status !== "published"),
      false,
      "结果只含已发布帖"
    );

    // ④ includeExpired 口径的空页回退：6 条 / 每页 2 条 → 第 4 页为空
    const allEmpty = await queries.searchByFts(match, 4, 2, "latest", "");
    assert.equal(allEmpty.items.length, 0);
    assert.equal(allEmpty.total, 6, "includeExpired 空页回退 total 仍为 6");

    // ⑤ 排序参数（priceAsc）走同一单查询，items/total 口径不变
    const byPrice = await queries.searchByFts(match, 1, 3, "priceAsc", liveCutoff);
    assert.equal(byPrice.total, 4, "priceAsc 排序下 total 仍为 4");
    assert.equal(byPrice.items.length, 3, "priceAsc 第 1 页应返回 3 条");
    assert.equal(
      byPrice.items.every((it) => it.status === "published"),
      true
    );
  });
});

/* PERF-I：deleteComment 两条 DELETE（comment_links + comments）旧实现是两次独立 run()，
 * 非事务；第二条失败会留下「链接已删、评论还在」的半状态。改为一事务提交，
 * 失败整批回滚，成功一次删净。 */
test("PERF-I：deleteComment 两条 DELETE 同一事务——comments 删除失败时 comment_links 整批回滚", async () => {
  await withTempStore("zhxb-perf-delc-", async (dbm) => {
    const queries = await import("../src/lib/queries.ts");
    const channelId = await dbm.insert(
      "INSERT INTO channels (slug, name, prefix, color) VALUES ('delc', '删评频道', '[D]', '#000000')"
    );
    const postId = await dbm.insert(
      `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
         is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
       VALUES (?, '删评用例帖', '', 'perf-delc', 'https://example.com/perf-delc', '', 'published',
         0, 0, 0, 0, '2026-12-31 00:00:00', 'fp-perf-delc', '2026-12-31 00:00:00')`,
      [channelId]
    );
    const commentId = await dbm.insert(
      `INSERT INTO comments (post_id, author, content, status, created_at)
       VALUES (?, '甲', '评论带链接 [链接]', 'published', '2026-12-31 00:00:00')`,
      [postId]
    );
    await dbm.insert(
      `INSERT INTO comment_links (comment_id, post_id, slot, raw_url, target_url, provider, label)
       VALUES (?, ?, 0, 'https://u.jd.com/abc', '', '', '')`,
      [commentId, postId]
    );
    const count = async (sql: string, params: unknown[] = []) =>
      Number((await dbm.one<{ c: number }>(sql, params))?.c ?? 0);

    // 故障注入：让事务内第二条 DELETE（comments）失败。旧的非事务实现第一条 DELETE 已自动提交
    // → comment_links 被删且回不来；事务化后两条必须一起回滚。
    await dbm.run(
      `CREATE TRIGGER perf_block_comment_delete BEFORE DELETE ON comments
       BEGIN SELECT RAISE(ABORT, 'perf deleteComment rollback'); END`
    );
    await assert.rejects(
      () => queries.deleteComment(commentId),
      /perf deleteComment rollback/,
      "事务内抛错应向外传播"
    );
    assert.equal(
      await count("SELECT COUNT(*) AS c FROM comment_links WHERE comment_id = ?", [commentId]),
      1,
      "comment_links 必须随事务回滚，不得留下「链接已删、评论还在」的半状态"
    );
    assert.equal(
      await count("SELECT COUNT(*) AS c FROM comments WHERE id = ?", [commentId]),
      1,
      "comments 删除失败后评论仍在"
    );

    // 去掉故障注入：正常调用一次删净两表，不留残余
    await dbm.run("DROP TRIGGER perf_block_comment_delete");
    await queries.deleteComment(commentId);
    assert.equal(
      await count("SELECT COUNT(*) AS c FROM comment_links WHERE comment_id = ?", [commentId]),
      0,
      "comment_links 应无残留"
    );
    assert.equal(
      await count("SELECT COUNT(*) AS c FROM comments WHERE id = ?", [commentId]),
      0,
      "comments 应无残留"
    );
  });
});

/* PERF-J：searchCommentsAndActivities 的 60s 读缓存（comments 全表 LIKE 之前每次搜索页请求都跑）。
 * 可证伪点：去掉 cached() 包裹后 ② 会重新查库读到改写后的评论 → 断言失败。 */
test("PERF-J：searchCommentsAndActivities 短 TTL 缓存——同 (trim 小写 q, limit) 命中缓存、失效后重建、空 q 不缓存", async () => {
  await withTempStore("zhxb-perf-ca-", async (dbm) => {
    const queries = await import("../src/lib/queries.ts");
    invalidateReadCache();
    const channelId = await dbm.insert(
      "INSERT INTO channels (slug, name, prefix, color) VALUES ('ca-search', '点评频道', '[C]', '#000000')"
    );
    const postId = await dbm.insert(
      `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
         is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
       VALUES (?, '带元宝的帖子', '', 'perf-ca', 'https://example.com/perf-ca', '', 'published',
         0, 0, 0, 0, '2026-12-31 00:00:00', 'fp-perf-ca', '2026-12-31 00:00:00')`,
      [channelId]
    );
    await dbm.insert(
      `INSERT INTO comments (post_id, author, content, status, created_at)
       VALUES (?, '甲', '这条评论提到元宝红包', 'published', '2026-12-31 00:00:00')`,
      [postId]
    );
    const cache = () => {
      const g = globalThis as unknown as { __zhxbCache?: Map<string, unknown> };
      if (!g.__zhxbCache) g.__zhxbCache = new Map();
      return g.__zhxbCache;
    };

    // ① 空 q / 超长 q 直接返回空结构，不写缓存
    const empty = await queries.searchCommentsAndActivities("   ");
    assert.deepEqual(empty, { comments: [], activities: [] });
    assert.equal(
      [...cache().keys()].some((k) => k.startsWith("search:comments:")),
      false,
      "空 q 不得写入缓存键"
    );

    // ② 首次查询：返回结构保持 { comments, activities }，key 用 trim 后小写 q + rowLimit
    const first = await queries.searchCommentsAndActivities(" 元宝 ");
    assert.deepEqual(Object.keys(first).sort(), ["activities", "comments"], "返回结构不得改变");
    assert.equal(first.comments.length, 1);
    assert.equal(first.comments[0]?.post_title, "带元宝的帖子");
    assert.ok(
      cache().has("search:comments:元宝:20"),
      "缓存键应为 search:comments:<trim 小写 q>:<limit>"
    );

    // ③ runNoCache 直接改库（刻意不清读缓存）：第二次同词（trim 后同 key，limit 缺省 20）
    // 必须命中缓存返回旧结果——若没包 cached() 会重新 LIKE 到 0 条
    await dbm.runNoCache("UPDATE comments SET content = '已改写不含关键词' WHERE post_id = ?", [
      postId,
    ]);
    const second = await queries.searchCommentsAndActivities("元宝");
    assert.equal(second.comments.length, 1, "第二次应命中缓存返回旧结果（证明 SQL 未重跑）");
    assert.match(second.comments[0]?.content ?? "", /元宝/);

    // ④ limit 参与缓存键：换了 limit 就是新 key，回源读到改写后的库 → 0 条
    const otherLimit = await queries.searchCommentsAndActivities("元宝", 5);
    assert.equal(otherLimit.comments.length, 0, "limit 变化应生成新缓存键并重新查库");
    assert.ok(cache().has("search:comments:元宝:5"));

    // ⑤ invalidateReadCache 后重建，同词同 limit 也读到最新库状态（评论已不含关键词）
    invalidateReadCache();
    assert.equal(
      cache().has("search:comments:元宝:20"),
      false,
      "invalidateReadCache 应清掉搜索缓存键"
    );
    const third = await queries.searchCommentsAndActivities("元宝");
    assert.equal(third.comments.length, 0, "失效后应重建缓存并读到最新库状态");

    // ⑥ 非 ASCII 大小写不得共用缓存键（SQLite LIKE 只对 ASCII 大小写不敏感）：
    // 全量 toLowerCase() 会把 É/é 折进同一 key，而 SQL LIKE 区分它们 → 跨大小写串读。
    // 修复口径：只归一 ASCII 字母（v1-scan-data R1）。可证伪：把 queries.ts 的 key 改回
    // trimmed.toLowerCase() 后本段必红（'CAFÉ' 会读到 'café' 写入的缓存）。
    await dbm.runNoCache(
      `INSERT INTO comments (post_id, author, content, status, created_at)
       VALUES (?, '乙', 'café 优惠券', 'published', '2026-12-31 00:00:00')`,
      [postId]
    );
    invalidateReadCache();
    const lower = await queries.searchCommentsAndActivities("café");
    assert.equal(lower.comments.length, 1, "SQL LIKE 对 'café' 命中 1 条");
    const upper = await queries.searchCommentsAndActivities("CAFÉ");
    assert.equal(upper.comments.length, 0, "SQL LIKE 对 'CAFÉ' 为 0，不得串读 'café' 的缓存");
  });
});
