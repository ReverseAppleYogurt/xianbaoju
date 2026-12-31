/**
 * 连续失败源（getRecentRunsBySource + computeFailingSources）与 health / worker 路由接线回归测试。
 *
 * 与 auto-dedupe.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 每个用例前删库重开；全程离线，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");
type SchedulePolicyModule = typeof import("../src/lib/schedule-policy.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-failing-sources-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;
let policy: SchedulePolicyModule;
let channelId = 0;
let seq = 0;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
  policy = await import("../src/lib/schedule-policy.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const g = globalThis as unknown as { __zhxbLocks?: Map<string, number> };
  g.__zhxbLocks?.clear();
  seq = 0;
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
}

async function seedSource(over: {
  name?: string;
  type?: string;
  is_active?: number;
  interval_min?: number;
}): Promise<number> {
  seq++;
  return db.insert(
    `INSERT INTO sources (name, type, channel_id, url, config, platform, interval_min, is_active, last_run_at)
     VALUES (?, ?, ?, ?, '{}', '', ?, ?, '')`,
    [
      over.name ?? `测试源${seq}`,
      over.type ?? "rss",
      channelId,
      `https://example.com/source/${seq}`,
      over.interval_min ?? 30,
      over.is_active ?? 1,
    ]
  );
}

async function seedRun(sourceId: number, error: string, startedAt = "2026-12-31 10:00:00") {
  return db.insert(
    `INSERT INTO source_runs (source_id, started_at, finished_at, fetched, added, skipped, error)
     VALUES (?, ?, ?, 1, 0, 0, ?)`,
    [sourceId, startedAt, startedAt, error]
  );
}

test("getRecentRunsBySource：每源只取最近 N 条且按 source_id 升序、同源 id 降序", async () => {
  await freshDb();
  const s1 = await seedSource({ name: "源1" });
  const s2 = await seedSource({ name: "源2" });

  for (let i = 1; i <= 5; i++) await seedRun(s1, `s1-${i}`);
  for (let i = 1; i <= 2; i++) await seedRun(s2, `s2-${i}`);

  const rows = await queries.getRecentRunsBySource(3);
  assert.deepEqual(rows, [
    { source_id: s1, error: "s1-5" },
    { source_id: s1, error: "s1-4" },
    { source_id: s1, error: "s1-3" },
    { source_id: s2, error: "s2-2" },
    { source_id: s2, error: "s2-1" },
  ]);
  // 只返回 source_id / error 两列
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ["error", "source_id"]);
  }

  // 默认 limitPerSource = 5：补到 s2 共 6 条后，s1/s2 各取 5 条
  for (let i = 3; i <= 6; i++) await seedRun(s2, `s2-${i}`);
  const rowsDefault = await queries.getRecentRunsBySource();
  assert.equal(rowsDefault.length, 10);
  assert.deepEqual(
    rowsDefault.filter((r) => r.source_id === s1).map((r) => r.error),
    ["s1-5", "s1-4", "s1-3", "s1-2", "s1-1"]
  );
  assert.deepEqual(
    rowsDefault.filter((r) => r.source_id === s2).map((r) => r.error),
    ["s2-6", "s2-5", "s2-4", "s2-3", "s2-2"]
  );
  // 空库/无运行记录时返回空数组
  await freshDb();
  assert.deepEqual(await queries.getRecentRunsBySource(3), []);
});

test("computeFailingSources + getRecentRunsBySource：连续失败源组合结果正确", async () => {
  await freshDb();
  const a = await seedSource({ name: "连续失败A" });
  const b = await seedSource({ name: "间断失败B" });
  const c = await seedSource({ name: "停用源C", is_active: 0 });
  const d = await seedSource({ name: "连续失败D" });

  // A：旧 ok，随后连续 3 次 error（最新 e3）
  await seedRun(a, "");
  await seedRun(a, "A-e1");
  await seedRun(a, "A-e2");
  await seedRun(a, "A-e3");
  // B：最新 e2、中间 ok、更早 e1 → 连续仅 1 次，不命中
  await seedRun(b, "B-e1");
  await seedRun(b, "");
  await seedRun(b, "B-e2");
  // C：连续 3 次 error 但已停用 → 排除
  await seedRun(c, "C-e1");
  await seedRun(c, "C-e2");
  await seedRun(c, "C-e3");
  // D：连续 4 次 error（最新 e4）
  for (let i = 1; i <= 4; i++) await seedRun(d, `D-e${i}`);

  const sources = await queries.getSources();
  const rows = await queries.getRecentRunsBySource(5);
  const failing = policy.computeFailingSources(sources, rows, 3);
  assert.deepEqual(failing, [
    { id: a, name: "连续失败A", consecutiveErrors: 3, lastError: "A-e3" },
    { id: d, name: "连续失败D", consecutiveErrors: 4, lastError: "D-e4" },
  ]);

  // 每源只看最近 2 条时，最多只能数出 2 次连续失败 → 阈值 3 下无人命中
  const recent2 = await queries.getRecentRunsBySource(2);
  assert.deepEqual(policy.computeFailingSources(sources, recent2, 3), []);
});

test("health 路由源码契约：failingSources 与 intervalMinutesOf 预算口径", () => {
  const health = fs.readFileSync(
    new URL("../src/app/api/health/route.ts", import.meta.url),
    "utf8"
  );
  assert.equal(
    health.includes(
      'import { computeFailingSources, intervalMinutesOf } from "@/lib/schedule-policy";'
    ),
    true,
    "health 必须从 schedule-policy 引入统一口径"
  );
  assert.equal(health.includes("getRecentRunsBySource(5)"), true);
  assert.equal(
    health.includes("const failingSources = computeFailingSources(sources, runsBySource, 3);"),
    true
  );
  assert.equal(health.includes("const budget = intervalMinutesOf(s) * 60_000 * 2;"), true);
  assert.equal(
    health.includes("Math.max(5, s.interval_min)"),
    false,
    "旧预算公式必须被 intervalMinutesOf 取代"
  );
  assert.equal(health.includes("stalledSources,"), true);
  assert.equal(health.includes("failingSources,"), true);
});

test("worker 路由源码契约：主通道按 dueOnly 只跑到期源（既有分支与返回体保持）", () => {
  const route = fs.readFileSync(
    new URL("../src/app/api/worker/run/route.ts", import.meta.url),
    "utf8"
  );
  assert.equal(
    route.includes('runActiveSources({ excludeUrlIncludes: "/openapi/", dueOnly: true })'),
    true
  );
  // 既有契约字符串不得被改动
  assert.equal(route.includes("if (body.autoDedupe) {"), true);
  assert.equal(route.includes("autoDedupe = await runAutoDedupeIfDue();"), true);
  assert.equal(
    route.includes(
      "return NextResponse.json({ results, autoReview, officialRank, huodongSync, autoDedupe });"
    ),
    true
  );
});
