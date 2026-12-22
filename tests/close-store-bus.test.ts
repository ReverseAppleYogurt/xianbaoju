/**
 * CON-05：closeStore() 必须清掉 SSE 事件总线全局监听集合 __zhxbBus。
 *
 * 旧实现清了 __zhxbSsePerIp / __zhxbPvBehavior 等全局单例，却漏删 __zhxbBus，
 * 换库/测试隔离后旧监听器闭包残留，subscriberCount() 虚高并占用 MAX_SSE_CLIENTS 名额。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type BusModule = typeof import("../src/lib/bus.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-bus-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let bus: BusModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  bus = await import("../src/lib/bus.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("subscribe 后 closeStore 必须清空 __zhxbBus，subscriberCount() 归零", async () => {
  await db.getStore();
  const unsubscribe = bus.subscribe(() => {});
  assert.equal(bus.subscriberCount(), 1, "subscribe 后应有 1 个监听器");

  await db.closeStore();
  const g = globalThis as unknown as Record<string, unknown>;
  assert.equal(g.__zhxbBus, undefined, "closeStore 应删除 globalThis.__zhxbBus");
  assert.equal(bus.subscriberCount(), 0, "closeStore 后不应残留 SSE 监听器");
  // 退订函数对已清空的集合再次调用也必须安全
  unsubscribe();
  assert.equal(bus.subscriberCount(), 0);
});
