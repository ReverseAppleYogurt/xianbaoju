import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import { MIGRATIONS } from "../src/lib/migrations.ts";

const V3_SQL: string[] = (() => {
  const migration = MIGRATIONS.find((m) => m.version === 3);
  if (!migration) throw new Error("缺少 v3 迁移");
  return migration.sql;
})();

function freshDb() {
  const db = new Database(":memory:");
  // 老库结构（与 schema.ts 的 v2 之前一致），迁移负责补列
  db.exec(`CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    author TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'published',
    created_at TEXT NOT NULL)`);
  for (const sql of V3_SQL) db.exec(sql);
  return db;
}

test("v3 迁移：给老库补上 source / source_id / quote 与部分唯一索引", () => {
  const db = freshDb();
  const cols = (db.prepare("PRAGMA table_info(comments)").all() as { name: string }[]).map(
    (c) => c.name
  );
  assert.ok(cols.includes("source"));
  assert.ok(cols.includes("source_id"));
  assert.ok(cols.includes("quote"));

  const idx = (db.prepare("PRAGMA index_list(comments)").all() as { name: string }[]).map(
    (i) => i.name
  );
  assert.ok(idx.includes("uq_comments_source"));
  db.close();
});

test("上游评论去重：同 (post_id, source, source_id) 第二次插入 changes=0", () => {
  const db = freshDb();
  const ins = db.prepare(
    `INSERT INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`
  );
  const args = [1, "冲冲冲", "蹲蹲链接", "published", "2026-11-09 20:20:00", "cjx8", "fp-1", ""];
  assert.equal(ins.run(...args).changes, 1);
  assert.equal(ins.run(...args).changes, 0);

  // 本站评论 source_id 为空，不参与唯一约束，可以连续插入
  assert.equal(
    ins.run(1, "u1", "hi", "published", "2026-11-09 20:21:00", "site", "", "").changes,
    1
  );
  assert.equal(
    ins.run(1, "u2", "hi2", "published", "2026-11-09 20:22:00", "site", "", "").changes,
    1
  );
  db.close();
});

test("上游评论去重：同指纹跨帖不互相冲突", () => {
  const db = freshDb();
  const ins = db.prepare(
    `INSERT INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`
  );
  assert.equal(
    ins.run(10, "a", "x", "published", "2026-11-09 20:20:00", "cjx8", "fp-x", "").changes,
    1
  );
  assert.equal(
    ins.run(11, "a", "x", "published", "2026-11-09 20:20:00", "cjx8", "fp-x", "").changes,
    1
  );
  db.close();
});
