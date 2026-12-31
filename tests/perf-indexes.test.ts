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
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";
import type { Database } from "sql.js";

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
