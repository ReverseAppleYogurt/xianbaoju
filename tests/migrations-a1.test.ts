import test from "node:test";
import assert from "node:assert/strict";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";

/**
 * A1 迁移（v24 / v31 / v32）的幂等性与列存在性。
 *
 * 老库用最小表模拟「迁移前结构」；新库直接跑 SCHEMA_SQL，guard 必须报「已有列」跳过 ALTER。
 * 必须与 migrations-expiry.test.ts 一样走 openDatabase 的 sql.js 兼容层：guard 里是
 * `db.run("SELECT ...")`，原生 better-sqlite3 对返回行的语句行为不同。
 */

function migration(version: number) {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`缺少 v${version} 迁移`);
  return m;
}

function oldDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'published',
    published_at TEXT NOT NULL,
    created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE ad_slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 8,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1)`);
  return db;
}

function columnNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA table_info(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function indexNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA index_list(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

/** 把 schema_migrations 预置到 vN，模拟已执行过 v1..vN 的老库 */
function markApplied(db: SqlJsCompat, through: number): void {
  db.exec(
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`
  );
  for (let v = 1; v <= through; v++) {
    db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [
      v,
      "legacy",
      "2026-12-28T00:00:00.000Z",
    ]);
  }
}

/** 复刻 db.ts:130-131 的 ensureDefaults 补列 + POST_DEFAULTS_INDEX_SQL */
function applyPostDefaults(db: SqlJsCompat): void {
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.run(POST_DEFAULTS_INDEX_SQL);
}

test("v24 给老库补 posts.group_key，默认空串", () => {
  const db = oldDb();
  for (const sql of migration(24).sql) db.run(sql);
  assert.ok(columnNames(db, "posts").includes("group_key"));
  db.run(
    "INSERT INTO posts (channel_id,title,published_at,created_at) VALUES (1,'t','2026-12-02 10:00:00','2026-12-02 10:00:00')"
  );
  const res = db.exec("SELECT group_key FROM posts");
  assert.equal(String(res[0].values[0][0]), "");
  db.close();
});

test("v31 给老库补 ad_slots.placement，默认 feed", () => {
  const db = oldDb();
  for (const sql of migration(31).sql) db.run(sql);
  assert.ok(columnNames(db, "ad_slots").includes("placement"));
  db.run("INSERT INTO ad_slots (title,start_at,end_at) VALUES ('a','2026-12-02','2026-12-03')");
  const res = db.exec("SELECT placement FROM ad_slots");
  assert.equal(String(res[0].values[0][0]), "feed");
  db.close();
});

test("v32 给老库补 ad_slots.weight，默认 1", () => {
  const db = oldDb();
  for (const sql of migration(31).sql) db.run(sql);
  for (const sql of migration(32).sql) db.run(sql);
  assert.ok(columnNames(db, "ad_slots").includes("weight"));
  db.run("INSERT INTO ad_slots (title,start_at,end_at) VALUES ('a','2026-12-02','2026-12-03')");
  const res = db.exec("SELECT weight FROM ad_slots");
  assert.equal(Number(res[0].values[0][0]), 1);
  db.close();
});

test("guard：老库缺列返回 false，补列后返回 true", () => {
  const db = oldDb();
  for (const version of [24, 31, 32]) {
    assert.equal(migration(version).guard?.(db as never), false, `v${version} old`);
  }
  for (const version of [24, 31, 32]) {
    for (const sql of migration(version).sql) db.run(sql);
  }
  for (const version of [24, 31, 32]) {
    assert.equal(migration(version).guard?.(db as never), true, `v${version} upgraded`);
  }
  db.close();
});

test("新库 SCHEMA_SQL 自带三列，runMigrations 二次执行零迁移", async () => {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  assert.ok(columnNames(db, "posts").includes("group_key"));
  assert.ok(columnNames(db, "ad_slots").includes("placement"));
  assert.ok(columnNames(db, "ad_slots").includes("weight"));

  const first = await runMigrations(db as never);
  const second = await runMigrations(db as never);
  assert.ok(first.applied.length > 0);
  assert.deepEqual(second.applied, []);
  db.close();
});

test("v10 半列库（仅 stat_events.device 已存在）：迁移补齐 region/ip_label，启动建索引不抛错", async () => {
  // 复刻 db.ts 的真实启动顺序：SCHEMA_SQL → runMigrations → ensureDefaults 等价补列 → POST_DEFAULTS_INDEX_SQL。
  const db = openDatabase(":memory:");
  db.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL DEFAULT '', channel_slug TEXT NOT NULL DEFAULT '',
    visitor_key TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL DEFAULT 'direct',
    source TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL)`);
  db.raw.exec(SCHEMA_SQL);
  markApplied(db, 10);
  db.run(
    `INSERT INTO stat_events (kind, target_type, source, device, created_at)
     VALUES ('crawler', 'site', 'Google', 'bot', '2026-12-28 08:00:00')`
  );

  // v11 逐列 guard：device 已存在仅跳过该列 ALTER，region/ip_label 仍须独立补列
  const guards = migration(11).sqlGuards ?? [];
  assert.equal(guards.length, migration(11).sql.length, "v11 逐句守卫应与 sql 一一对齐");
  assert.equal(guards[0]?.(db as never), true, "device 已存在应跳过该列 ALTER");
  assert.equal(guards[1]?.(db as never), false, "缺 region 应执行补列");
  assert.equal(guards[2]?.(db as never), false, "缺 ip_label 应执行补列");
  assert.equal(columnNames(db, "stat_events").includes("region"), false);
  assert.equal(columnNames(db, "stat_events").includes("ip_label"), false);

  await assert.doesNotReject(() => runMigrations(db as never), "startup migrations 不应抛错");
  const cols = columnNames(db, "stat_events");
  for (const name of ["device", "region", "ip_label"]) {
    assert.ok(cols.includes(name), `迁移后缺少 stat_events.${name}`);
  }
  const row = db.exec("SELECT device, region, ip_label FROM stat_events")[0].values[0];
  assert.deepEqual(row.map(String), ["bot", "", ""], "历史行补列默认值应为 ''");

  assert.doesNotThrow(() => applyPostDefaults(db), "POST_DEFAULTS_INDEX_SQL 不应抛 no such column");
  assert.ok(indexNames(db, "stat_events").includes("idx_stat_events_ip_label"));
  assert.deepEqual((await runMigrations(db as never)).applied, [], "二次执行必须幂等");
  db.close();
});

test("v43 半列库（monetizable 已存在时 guard 命中）：拆出的无 guard 回填仍把存量帖置 1", async () => {
  const legacy = SCHEMA_SQL.replace(/^\s*monetizable INTEGER NOT NULL DEFAULT 0,?\r?\n/m, "");
  assert.notEqual(legacy, SCHEMA_SQL, "SCHEMA_SQL 应包含 posts.monetizable 列");
  const db = openDatabase(":memory:");
  db.raw.exec(legacy);
  // 模拟老库在 v43 执行前已手工/并发预建 monetizable（旧 guard 会跳过整段 sql 含回填）
  db.run("ALTER TABLE posts ADD COLUMN monetizable INTEGER NOT NULL DEFAULT 0");
  db.run(
    `INSERT INTO posts (id, channel_id, title, published_at, created_at) VALUES
       (1, 1, '有转链', '2026-12-28 08:00:00', '2026-12-28 08:00:00'),
       (2, 1, '只有原链', '2026-12-28 10:00:00', '2026-12-28 10:00:00'),
       (3, 1, '无链接', '2026-12-28 09:00:00', '2026-12-28 09:00:00')`
  );
  db.run(
    `INSERT INTO post_links (post_id, raw_url, target_url, provider) VALUES
       (1, 'https://u.jd.com/a', 'https://union-click.jd.com/a', 'jd'),
       (2, 'https://item.jd.com/2.html', 'https://item.jd.com/2.html', '')`
  );

  const m43 = migration(43);
  assert.equal(
    m43.guard?.(db as never),
    true,
    "已有 monetizable 列时 v43 guard 应命中，跳过 ALTER"
  );
  assert.deepEqual(m43.sql, [
    `ALTER TABLE posts ADD COLUMN monetizable INTEGER NOT NULL DEFAULT 0`,
  ]);
  assert.ok(
    m43.unguardedSql?.some((sql) => sql.includes("UPDATE posts SET monetizable = 1")),
    "存量回填必须拆到不受 guard 影响的 unguardedSql"
  );
  const first = await runMigrations(db as never);
  assert.ok(first.applied.includes(43), "应应用 v43（guard 命中跳过补列但执行回填）");
  const res = db.exec("SELECT id, monetizable FROM posts ORDER BY id");
  assert.deepEqual(
    res[0].values.map((row) => [Number(row[0]), Number(row[1])]),
    [
      [1, 1],
      [2, 0],
      [3, 0],
    ],
    "provider 非空的存量帖回填 1，其余保持 0"
  );

  assert.doesNotThrow(() => applyPostDefaults(db));
  assert.deepEqual((await runMigrations(db as never)).applied, [], "二次执行必须幂等");
  db.close();
});
