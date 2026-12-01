/**
 * 搜索词记账滥用防护：按 IP 限流 + 热门词入池门槛。
 * 与 queries.test.ts 同样的隔离方式：DB_PATH 指向临时库，不写真实数据库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type SuggestModule = typeof import("../src/lib/suggest.ts");
type Bucket = { hits: number[]; windowMs: number };

const TMP_DIR = path.join(os.tmpdir(), `zhxb-suggest-abuse-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const savedEnv = {
  DB_PATH: process.env.DB_PATH,
  SEED_DEMO: process.env.SEED_DEMO,
  RATE_LIMIT_MULTIPLIER: process.env.RATE_LIMIT_MULTIPLIER,
};
// 必须在 import db.ts / ratelimit.ts 之前设置：两者都是模块级常量，只读一次
process.env.DB_PATH = DB_FILE;
delete process.env.SEED_DEMO;
process.env.RATE_LIMIT_MULTIPLIER = "1";

let db: DbModule;
let suggestLib: SuggestModule;

before(async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  suggestLib = await import("../src/lib/suggest.ts");
  await db.getStore();
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshState(): Promise<void> {
  (globalThis as unknown as { __zhxbRl?: Map<string, Bucket> }).__zhxbRl = new Map();
  suggestLib.clearSuggestCache();
  await db.run("DELETE FROM search_queries");
}

test("搜索词：同一 IP 超过 8 次/分钟后拒绝写库，换 IP 仍可写", async () => {
  await freshState();
  for (let i = 0; i < 8; i++) {
    await suggestLib.recordSearchQuery(`限流测试${i}`, "198.51.100.10");
  }

  const blocked = "限流测试被拒";
  await suggestLib.recordSearchQuery(blocked, "198.51.100.10");
  let rows = await db.all<{ q: string }>("SELECT q FROM search_queries");
  assert.equal(rows.length, 8, "第 9 次同 IP 搜索不能写库");
  assert.ok(!rows.some((row) => row.q === blocked), "被限流的词不应落库");

  await suggestLib.recordSearchQuery("另一台机器", "198.51.100.11");
  rows = await db.all<{ q: string }>("SELECT q FROM search_queries");
  assert.equal(rows.length, 9, "另一个 IP 不应被误伤");
});

test("热门词：hits=1 的刚注入词不进默认联想，hits>=2 才入池", async () => {
  await freshState();
  const at = "2026-12-01 00:00:00";
  await db.run("INSERT INTO search_queries (q, hits, last_at) VALUES (?, ?, ?)", [
    "一次性垃圾词",
    1,
    at,
  ]);
  await db.run("INSERT INTO search_queries (q, hits, last_at) VALUES (?, ?, ?)", [
    "常搜好词",
    2,
    at,
  ]);

  const texts = (await suggestLib.suggest("", 20)).map((item) => item.text);
  assert.ok(texts.includes("常搜好词"), "达到门槛的真实搜索词应入池");
  assert.ok(!texts.includes("一次性垃圾词"), "hits=1 的刚注入词不能直接进全站默认联想");
});

test("搜索词：被限流拒绝的词不占去重槽，换 IP 仍可写库", async () => {
  await freshState();
  for (let i = 0; i < 8; i++) {
    await suggestLib.recordSearchQuery(`配额占用词${i}`, "198.51.100.20");
  }

  const blocked = "被限流词";
  await suggestLib.recordSearchQuery(blocked, "198.51.100.20");
  let rows = await db.all<{ q: string }>("SELECT q FROM search_queries");
  assert.equal(rows.length, 8, "第 9 次同 IP 搜索不能写库");
  assert.ok(!rows.some((row) => row.q === blocked), "被限流的词不应落库");

  await suggestLib.recordSearchQuery(blocked, "198.51.100.21");
  rows = await db.all<{ q: string }>("SELECT q FROM search_queries");
  assert.equal(rows.length, 9, "换 IP 搜同一被拒词应成功写库");
  assert.ok(
    rows.some((row) => row.q === blocked),
    "被限流拒绝的词不应占用全局去重槽"
  );
});
