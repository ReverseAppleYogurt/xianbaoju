import test from "node:test";
import assert from "node:assert/strict";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";

/**
 * 干净点击口径 v34/v35/v36：单列单迁移 + 单列 guard。
 * 老库先插入历史行，再验证 ADD COLUMN 的默认值 0；新库 SCHEMA_SQL 不得含这三列，
 * 否则迁移会 duplicate column 让启动失败。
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
    published_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    pv INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE post_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    raw_url TEXT NOT NULL,
    target_url TEXT NOT NULL,
    clicks INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE link_clicks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    link_id INTEGER NOT NULL,
    created_at TEXT NOT NULL)`);
  // 历史行必须先存在：ALTER 后默认值必须落到已有行，不能只对新行生效。
  db.run(
    "INSERT INTO posts (channel_id,title,published_at,created_at) VALUES (1,'t','2026-12-03 10:00:00','2026-12-03 10:00:00')"
  );
  db.run(
    "INSERT INTO post_links (post_id,raw_url,target_url,clicks) VALUES (1,'https://a.test','https://a.test',7)"
  );
  db.run("INSERT INTO link_clicks (post_id,link_id,created_at) VALUES (1,1,'2026-12-03 10:00:00')");
  return db;
}

function columnNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA table_info(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function scalar(db: SqlJsCompat, sql: string): number {
  const res = db.exec(sql);
  return Number(res[0]?.values[0]?.[0] ?? -1);
}

test("v34/v35/v36：guard false→true，SQL 后列存在且历史行默认 0", () => {
  const db = oldDb();
  const cases: Array<[number, string, string]> = [
    [34, "link_clicks", "is_clean"],
    [35, "post_links", "clicks_clean"],
    [36, "posts", "pv_clean"],
  ];
  for (const [version] of cases) {
    assert.equal(migration(version).guard?.(db as never), false, `v${version} old`);
  }
  for (const [version, table, column] of cases) {
    for (const sql of migration(version).sql) db.run(sql);
    assert.equal(migration(version).guard?.(db as never), true, `v${version} upgraded`);
    assert.ok(columnNames(db, table).includes(column), `${table}.${column} 应存在`);
    assert.equal(scalar(db, `SELECT ${column} FROM ${table} LIMIT 1`), 0, `${column} 历史行默认 0`);
  }
  db.close();
});

test("SCHEMA_SQL 不含干净点击三列，避免新库 ADD COLUMN 时 duplicate column", () => {
  for (const column of ["is_clean", "clicks_clean", "pv_clean"]) {
    assert.equal(SCHEMA_SQL.includes(column), false, `SCHEMA_SQL 不应含 ${column}`);
  }
});

test("runMigrations：新库一次应用 v34-v36，二次执行零迁移", async () => {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  const first = await runMigrations(db as never);
  for (const version of [34, 35, 36]) {
    assert.ok(first.applied.includes(version), `首次迁移应包含 v${version}`);
  }
  const second = await runMigrations(db as never);
  assert.deepEqual(second.applied, []);
  db.close();
});
