/**
 * openapi 采集加固 + 微博时间处理回归：
 * - CJX8_OPENAPI_TOKEN 缺失：真实源抛错（不再静默成功），预览（source.id=0）仍零请求返回 []；
 * - 429：按 Retry-After 写 channels_meta.openapi_cooldown_until:<sourceId>，冷却期内零请求；
 * - 401/403：不写 openapi_fail:*、不推进游标，直接抛错（由 source_runs.error 记录）；
 * - 503：保持原 MAX_FAILS=5 跳分钟并推进游标的语义；
 * - 微博：formatWeiboTime 固定 +08、toPost 带 createdAtMs、weiboStamp 兼容新旧格式。
 *
 * 隔离方式与 tests/close-store-bus.test.ts 一致：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 且必须在 import db.ts 之前设置（DB_PATH 是模块级常量）。
 */
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type OpenapiModule = typeof import("../src/lib/fetchers-openapi.ts");
type ParseModule = typeof import("../src/lib/openapi-parse.ts");
type WeiboModule = typeof import("../src/lib/weibo.ts");
type Source = import("../src/lib/types.ts").Source;

const TMP_DIR = path.join(os.tmpdir(), `zhxb-openapi-hard-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const API_URL = "https://official.example/openapi/post";

let db: DbModule;
let openapi: OpenapiModule;
let parse: ParseModule;
let weibo: WeiboModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  process.env.ALLOW_PRIVATE_SOURCES = "1";
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  openapi = await import("../src/lib/fetchers-openapi.ts");
  parse = await import("../src/lib/openapi-parse.ts");
  weibo = await import("../src/lib/weibo.ts");
});

beforeEach(async () => {
  await db.run("DELETE FROM channels_meta WHERE k LIKE 'openapi_%'");
  process.env.CJX8_OPENAPI_TOKEN = "TEST-TOKEN";
});

after(async () => {
  delete process.env.ALLOW_PRIVATE_SOURCES;
  delete process.env.CJX8_OPENAPI_TOKEN;
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function makeSource(id: number, config = "{}"): Source {
  return {
    id,
    name: `openapi-test-${id}`,
    type: "openapi",
    channel_id: 1,
    url: API_URL,
    config,
    platform: "",
    interval_min: 1,
    is_active: 1,
    last_run_at: "",
    total_runs: 0,
    ok_runs: 0,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function metaValue(key: string): Promise<string | undefined> {
  const row = await db.one<{ v: string }>("SELECT v FROM channels_meta WHERE k = ?", [key]);
  return row?.v;
}

// ---------- 1. token 缺失 ----------

test("token 缺失：真实源抛错且零请求，预览（id=0）返回 [] 且零请求", async () => {
  delete process.env.CJX8_OPENAPI_TOKEN;
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse([]);
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => openapi.openapiItems(makeSource(11), { fetchImpl }),
    (err: Error) => {
      assert.match(err.message, /CJX8_OPENAPI_TOKEN/);
      return true;
    }
  );
  assert.equal(calls, 0, "真实源缺 token 不应发出请求");

  const preview = await openapi.openapiItems(makeSource(0), { fetchImpl });
  assert.deepEqual(preview, []);
  assert.equal(calls, 0, "预览路径缺 token 仍应零请求");
});

test("token 缺失：显式 dryRun 的真实源不抛错、零请求", async () => {
  delete process.env.CJX8_OPENAPI_TOKEN;
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse([]);
  }) as unknown as typeof fetch;

  const out = await openapi.openapiItems(makeSource(12), { fetchImpl, dryRun: true });
  assert.deepEqual(out, []);
  assert.equal(calls, 0);
});

// ---------- 2. 429 ----------

test("429 + Retry-After:120：写 cooldown、不写 failKey、冷却期内第二次零请求", async () => {
  const source = makeSource(101);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("too many requests", {
      status: 429,
      headers: { "Retry-After": "120" },
    });
  }) as unknown as typeof fetch;

  const beforeMs = Date.now();
  const first = await openapi.openapiItems(source, { fetchImpl });
  assert.deepEqual(first, []);
  assert.equal(calls, 1, "429 只尝试一次即中止本轮");

  const untilRaw = await metaValue("openapi_cooldown_until:101");
  assert.ok(untilRaw, "应写入冷却键");
  const { parseStamp } = await import("../src/lib/format.ts");
  const until = parseStamp(untilRaw as string).getTime();
  assert.ok(Number.isFinite(until));
  assert.ok(until >= beforeMs + 110_000 && until <= Date.now() + 125_000, "冷却时间约 now+120s");

  const failRows = await db.all("SELECT k FROM channels_meta WHERE k LIKE 'openapi_fail:%'");
  assert.equal(failRows.length, 0, "429 不应写失败计数");
  assert.equal(await metaValue("openapi_cursor:101"), undefined, "429 不应推进游标");

  // 同一源、时间未变：直接返回 []，不再发请求
  const second = await openapi.openapiItems(source, { fetchImpl });
  assert.deepEqual(second, []);
  assert.equal(calls, 1, "冷却期内不应再发请求");
});

test("429 Retry-After 上限 300s，缺失/非法默认 60s；dryRun 不写冷却键", async () => {
  const { parseStamp } = await import("../src/lib/format.ts");

  const capped = (async () =>
    new Response("rate", {
      status: 429,
      headers: { "Retry-After": "999" },
    })) as unknown as typeof fetch;
  const t0 = Date.now();
  await openapi.openapiItems(makeSource(102), { fetchImpl: capped });
  const cappedUntil = parseStamp(
    (await metaValue("openapi_cooldown_until:102")) as string
  ).getTime();
  assert.ok(cappedUntil >= t0 + 290_000 && cappedUntil <= Date.now() + 305_000, "上限 300s");

  const fallback = (async () =>
    new Response("rate", {
      status: 429,
      headers: { "Retry-After": "soon" },
    })) as unknown as typeof fetch;
  const t1 = Date.now();
  await openapi.openapiItems(makeSource(103), { fetchImpl: fallback });
  const defUntil = parseStamp((await metaValue("openapi_cooldown_until:103")) as string).getTime();
  assert.ok(defUntil >= t1 + 50_000 && defUntil <= Date.now() + 65_000, "非法值默认 60s");

  let calls = 0;
  const dry = (async () => {
    calls += 1;
    return new Response("rate", { status: 429, headers: { "Retry-After": "300" } });
  }) as unknown as typeof fetch;
  const out = await openapi.openapiItems(makeSource(104), { fetchImpl: dry, dryRun: true });
  assert.deepEqual(out, []);
  assert.equal(calls, 1);
  assert.equal(await metaValue("openapi_cooldown_until:104"), undefined, "dryRun 不写冷却键");
});

test("429 出现在部分成功之后：保留已抓条目并推进到最后一个成功分钟", async () => {
  const target = parse.shiftMinute(parse.cnMinute(), -1);
  const cursor = parse.shiftMinute(target, -2);
  const source = makeSource(105);
  await db.run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)", [
    "openapi_cursor:105",
    cursor,
  ]);

  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) return jsonResponse([{ id: 9001, title: "第一分钟线报" }]);
    return new Response("rate", { status: 429, headers: { "Retry-After": "30" } });
  }) as unknown as typeof fetch;

  const out = await openapi.openapiItems(source, { fetchImpl });
  assert.equal(calls, 2);
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "第一分钟线报");
  assert.equal(await metaValue("openapi_cursor:105"), parse.shiftMinute(target, -1));
  assert.ok(await metaValue("openapi_cooldown_until:105"));
  const failRows = await db.all("SELECT k FROM channels_meta WHERE k LIKE 'openapi_fail:%'");
  assert.equal(failRows.length, 0);
});

// ---------- 3. 401 / 403 ----------

for (const status of [401, 403]) {
  test(`${status}：抛鉴权错误、不写 openapi_fail、不推进游标（${status}）`, async () => {
    const target = parse.shiftMinute(parse.cnMinute(), -1);
    const cursor = target; // 游标已追平目标分钟 → 本轮只拉 target
    const source = makeSource(200 + (status === 403 ? 1 : 0));
    const sid = source.id;
    await db.run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)", [
      `openapi_cursor:${sid}`,
      cursor,
    ]);

    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("denied", { status });
    }) as unknown as typeof fetch;

    await assert.rejects(
      () => openapi.openapiItems(source, { fetchImpl }),
      (err: Error) => {
        assert.match(err.message, new RegExp(`官方接口鉴权失败（HTTP ${status}）`));
        return true;
      }
    );
    assert.equal(calls, 1);
    const failRows = await db.all("SELECT k FROM channels_meta WHERE k LIKE 'openapi_fail:%'");
    assert.equal(failRows.length, 0, "401/403 不应消耗失败次数");
    assert.equal(await metaValue(`openapi_cursor:${sid}`), cursor, "401/403 不应推进游标");
  });
}

// ---------- 4. 503 回归：MAX_FAILS=5 ----------

test("503 连续失败：前 4 次保留游标并报错，第 5 次跳过该分钟并推进游标（回归）", async () => {
  const source = makeSource(301);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("unavailable", { status: 503 });
  }) as unknown as typeof fetch;

  for (let i = 1; i <= 4; i++) {
    await assert.rejects(() => openapi.openapiItems(source, { fetchImpl }), /openapi 整轮失败/);
    assert.equal(await metaValue("openapi_cursor:301"), undefined, `第 ${i} 次失败不应推进游标`);
  }
  const fifth = await openapi.openapiItems(source, { fetchImpl });
  assert.deepEqual(fifth, []);
  assert.equal(calls, 5);

  const cursor = await metaValue("openapi_cursor:301");
  assert.match(String(cursor ?? ""), /^\d{12}$/, "第 5 次失败后应推进游标");
  const failRows = await db.all("SELECT k FROM channels_meta WHERE k LIKE 'openapi_fail:%'");
  assert.equal(failRows.length, 0, "跳过后应清理失败键");
});

// ---------- 5. 微博时间 ----------

test("formatWeiboTime：固定 +08 输出 YYYY-MM-DD HH:mm:ss", () => {
  const ms = Date.UTC(2026, 10, 4, 1, 30, 5); // UTC 01:30:05 = +08 09:30:05
  assert.equal(weibo.formatWeiboTime(ms), "2026-11-04 09:30:05");
  // 跨天：UTC 2026-12-31 16:00:00 = +08 2027-01-01 00:00:00
  assert.equal(weibo.formatWeiboTime(Date.UTC(2026, 11, 31, 16, 0, 0)), "2027-01-01 00:00:00");
  assert.equal(weibo.formatWeiboTime(Number.NaN), "");
});

test("formatWeiboTime：换时区子进程输出一致（不依赖 TZ / ICU）", () => {
  const href = pathToFileURL(path.join(process.cwd(), "src/lib/weibo.ts")).href;
  const code =
    `import { formatWeiboTime } from ${JSON.stringify(href)};` +
    `process.stdout.write(formatWeiboTime(${Date.UTC(2026, 10, 4, 1, 30, 5)}));`;
  const out = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", code],
    { env: { ...process.env, TZ: "America/New_York" }, encoding: "utf8" }
  ).trim();
  assert.equal(out, "2026-11-04 09:30:05");
});

test("toPost：补 createdAtMs（epoch 毫秒）与固定 +08 时间串，未给时间时为 undefined", () => {
  const older = weibo.toPost({
    idstr: "1001",
    mblogid: "Mb001",
    text: "旧帖 线报内容",
    created_at: "Wed Nov 04 09:30:05 +0800 2026",
    user: { idstr: "u1", screen_name: "博主甲" },
  });
  const newer = weibo.toPost({
    idstr: "1002",
    mblogid: "Mb002",
    text: "新帖 线报内容",
    created_at: "Wed Nov 04 10:00:00 +0800 2026",
    user: { idstr: "u1", screen_name: "博主甲" },
  });
  const noTime = weibo.toPost({
    idstr: "1003",
    mblogid: "Mb003",
    text: "无时间",
    user: { idstr: "u1", screen_name: "博主甲" },
  });

  assert.ok(older && newer && noTime);
  assert.equal(older.createdAtMs, Date.UTC(2026, 10, 4, 1, 30, 5));
  assert.equal(older.createdAt, "2026-11-04 09:30:05");
  assert.equal(newer.createdAtMs, Date.UTC(2026, 10, 4, 2, 0, 0));
  assert.equal(newer.createdAt, "2026-11-04 10:00:00");
  assert.equal(noTime.createdAtMs, undefined);
  assert.equal(noTime.createdAt, "");

  // 采集层按 createdAtMs 倒序（新帖在前），与此前格式串排序口径一致
  const sorted = [older, newer].sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
  assert.deepEqual(
    sorted.map((p) => p.id),
    ["1002", "1001"]
  );
});

test("weiboStamp：兼容横杠（新固定格式）、斜杠（旧 zh-CN 串）与 T 分隔，非法返回 undefined", () => {
  assert.equal(weibo.weiboStamp("2026-11-04 09:30:05"), "2026-11-04 09:30:05");
  assert.equal(weibo.weiboStamp("2026/11/4 09:30:05"), "2026-11-04 09:30:05");
  assert.equal(weibo.weiboStamp("2026-11-04T09:30:05"), "2026-11-04 09:30:05");
  assert.equal(weibo.weiboStamp("2026-1-4 9:30:05"), "2026-01-04 09:30:05");
  assert.equal(weibo.weiboStamp(""), undefined);
  assert.equal(weibo.weiboStamp("昨天 09:30"), undefined);
});
