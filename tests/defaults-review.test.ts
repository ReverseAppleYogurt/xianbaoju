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

function addPost(
  db: Database,
  opts: { title: string; status: string; reviewedAt: string; source?: string }
): number {
  db.run(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, status,
       reviewed_at, published_at, fingerprint, created_at)
     VALUES (1, ?, '', ?, 'https://example.com/p', ?, ?, '2026-11-01 10:00:00', ?, '2026-11-01 10:00:00')`,
    [
      opts.title,
      opts.source ?? "微博搜索 · 线报",
      opts.status,
      opts.reviewedAt,
      `fp-${Math.random()}`,
    ]
  );
  return Number(db.exec("SELECT last_insert_rowid() AS id")[0].values[0][0]);
}

function statusOf(db: Database, id: number): string {
  return String(db.exec(`SELECT status FROM posts WHERE id = ${id}`)[0].values[0][0]);
}

const JUNK = "今天随手记一件小事随便写够十二个字了吧";
const DEAL = "京东抽纸24包到手29.9元包邮到家便宜";

test("启动复检：人工审核过的帖免疫、未审核的 published 垃圾帖仍降级（质量闸门不失效）", async () => {
  const db = await freshDb();
  const approved = addPost(db, {
    title: JUNK,
    status: "published",
    reviewedAt: "2026-11-22 10:00:00",
  });
  const rawPublished = addPost(db, { title: JUNK, status: "published", reviewedAt: "" });
  const junkDraft = addPost(db, { title: JUNK, status: "draft", reviewedAt: "" });
  const dealDraft = addPost(db, { title: DEAL, status: "draft", reviewedAt: "" });

  ensureDefaults(db);

  assert.equal(statusOf(db, approved), "published", "人工审核过的帖不应被复检打回 draft");
  assert.equal(
    statusOf(db, rawPublished),
    "draft",
    "未审核的 published 垃圾帖必须被降级（质量闸门）"
  );
  assert.equal(statusOf(db, junkDraft), "draft", "未审核且无优惠信号的草稿应保持 draft");
  assert.equal(
    statusOf(db, dealDraft),
    "published",
    "未审核且有优惠信号的草稿应被复检转为 published"
  );
  db.close();
});

test("启动复检：论坛源路径同样免疫人工审核帖", async () => {
  const db = await freshDb();
  const forum = "线报酷 · 小嘀咕";
  const approved = addPost(db, {
    title: JUNK,
    status: "published",
    reviewedAt: "2026-11-22 10:00:00",
    source: forum,
  });
  const raw = addPost(db, { title: JUNK, status: "published", reviewedAt: "", source: forum });

  ensureDefaults(db);

  assert.equal(statusOf(db, approved), "published", "论坛源人工审核帖应免疫复检");
  assert.equal(statusOf(db, raw), "draft", "论坛源未审核垃圾帖应被降级");
  db.close();
});

test("新策略：PREPUBLISH_MANUAL_REVIEW=0 时启动复检不再把已发布帖打回 draft", async () => {
  const previous = process.env.PREPUBLISH_MANUAL_REVIEW;
  process.env.PREPUBLISH_MANUAL_REVIEW = "0";
  try {
    const db = await freshDb();
    const rawPublished = addPost(db, { title: JUNK, status: "published", reviewedAt: "" });
    const feedbackDraft = addPost(db, {
      title: DEAL,
      status: "draft",
      reviewedAt: "feedback-pending",
    });

    ensureDefaults(db);

    assert.equal(statusOf(db, rawPublished), "published", "新策略不再前置转人工");
    assert.equal(statusOf(db, feedbackDraft), "draft", "反馈转入的人工队列不因启动复检被自动发布");
    db.close();
  } finally {
    if (previous === undefined) delete process.env.PREPUBLISH_MANUAL_REVIEW;
    else process.env.PREPUBLISH_MANUAL_REVIEW = previous;
  }
});

test("启动复检：人工 reject 的草稿（reviewed_at 非空）保持 draft 不被强标题规则复活", async () => {
  const db = await freshDb();
  const rejected = addPost(db, { title: DEAL, status: "draft", reviewedAt: "2026-11-22 11:00:00" });

  ensureDefaults(db);

  assert.equal(statusOf(db, rejected), "draft", "人工下架的帖不应被启动复检自动发布");
  db.close();
});

test("migration v9 幂等：库已有 reviewed_at 列（手工/并发加过）跑迁移不报 duplicate column", async () => {
  const db = new SQL.Database();
  db.run(SCHEMA_SQL);
  db.run(`ALTER TABLE posts ADD COLUMN reviewed_at TEXT NOT NULL DEFAULT ''`);
  let migrated = false;
  try {
    await runMigrations(db);
    migrated = true;
  } catch {
    migrated = false;
  }
  assert.equal(migrated, true, "预置同名列时 guard 应跳过 ALTER，迁移不应失败");
  const v = db.exec("SELECT version FROM schema_migrations WHERE version = 9")[0]?.values;
  assert.ok(v && v.length === 1, "v9 应被记录为已应用（即使跳过了 SQL）");
  db.close();
});
