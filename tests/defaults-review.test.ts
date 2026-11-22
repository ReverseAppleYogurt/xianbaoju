import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import type { Database } from "sql.js";

register("./support/loader.mjs", import.meta.url);

const initSqlJs = (await import("sql.js")).default;
const { SCHEMA_SQL } = await import("../src/lib/schema.ts");
const { ensureDefaults } = await import("../src/lib/defaults.ts");
const { runMigrations } = await import("../src/lib/migrations.ts");

const SQL = await initSqlJs({
  wasmBinary: Uint8Array.from(fs.readFileSync("node_modules/sql.js/dist/sql-wasm.wasm")).buffer,
});

async function freshDb() {
  const db = new SQL.Database();
  db.run(SCHEMA_SQL);
  // 与 createStore 一致：SCHEMA_SQL 之后跑版本化迁移，v9 会补 posts.reviewed_at
  await runMigrations(db);
  return db;
}

function addWeiboPost(db: Database, title: string, status: string, reviewedAt: string): number {
  db.run(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, status,
       reviewed_at, published_at, fingerprint, created_at)
     VALUES (1, ?, '', '微博搜索 · 线报', 'https://example.com/p', ?, ?, '2026-11-01 10:00:00', ?, '2026-11-01 10:00:00')`,
    [title, status, reviewedAt, `fp-${Math.random()}`]
  );
  return Number(db.exec("SELECT last_insert_rowid() AS id")[0].values[0][0]);
}

test("启动复检跳过人工审核帖、仍处理未审核帖（草稿堆积根因回归）", async () => {
  const db = await freshDb();
  const junkTitle = "今天随手记一件小事随便写够十二个字了吧";
  const dealTitle = "京东抽纸24包到手29.9元包邮到家便宜";

  const approved = addWeiboPost(db, junkTitle, "published", "2026-11-22 10:00:00");
  const junkDraft = addWeiboPost(db, junkTitle, "draft", "");
  const dealDraft = addWeiboPost(db, dealTitle, "draft", "");

  ensureDefaults(db);

  const statusOf = (id: number) =>
    String(db.exec(`SELECT status FROM posts WHERE id = ${id}`)[0].values[0][0]);
  assert.equal(statusOf(approved), "published", "人工审核过的帖不应被启动复检打回 draft");
  assert.equal(statusOf(junkDraft), "draft", "未审核且无优惠信号的草稿应保持 draft");
  assert.equal(statusOf(dealDraft), "published", "未审核且有优惠信号的草稿应被复检转为 published");
  db.close();
});
