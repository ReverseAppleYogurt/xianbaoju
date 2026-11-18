/**
 * 回归：SEED_DEMO=1 在「已有内置频道但 0 帖」的复制库上必须种出已发布帖子。
 * 契约/E2E 启动的服务端会复制主库做临时库，主库恰好是这个形态；
 * 旧判断 `channels===0 && posts===0` 会让它永远不种，导致 feed/sitemap 空。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-seeddemo-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
let db: DbModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ["DB_PATH", "SEED_DEMO"]) savedEnv[key] = process.env[key];
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("空壳库有内置频道且 posts=0 时，SEED_DEMO=1 仍种出已发布帖子", async () => {
  // 第一次启动：不设 SEED_DEMO，建出只有内置频道的空壳库（模拟主库形态）
  delete process.env.SEED_DEMO;
  await db.getStore();
  const channels = await db.one("SELECT COUNT(*) AS c FROM channels");
  assert.ok(Number(channels?.c) > 0, "ensureDefaults 应写入内置频道");
  const beforePosts = await db.one("SELECT COUNT(*) AS c FROM posts");
  assert.equal(Number(beforePosts?.c), 0);
  await db.closeStore();

  // 第二次启动：模拟契约测试复制空壳库后带 SEED_DEMO=1 启动
  process.env.SEED_DEMO = "1";
  await db.getStore();
  const afterPosts = await db.one("SELECT COUNT(*) AS c FROM posts WHERE status='published'");
  assert.ok(
    Number(afterPosts?.c) > 0,
    "SEED_DEMO=1 应在 posts=0 但 channels>0 的库上种出已发布帖子"
  );
});
