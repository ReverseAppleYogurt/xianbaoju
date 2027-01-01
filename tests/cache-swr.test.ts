/**
 * 读缓存 SWR（stale-while-revalidate）契约测试（2027-01-01 用户体感性能轮）。
 *
 * 背景：cache.ts 只有硬 TTL——TTL 过期后的第一个请求要阻塞扛住整次重算
 * （生产实测首页冷态 ~1.8s）。本轮给 cached() 加「过期立即回旧值 + 后台单飞刷新」，
 * 需要 lock 住的行为：
 *  1. 新鲜命中不重算（既有语义不回退）
 *  2. 过期但在宽限期内：立即回旧值，不等待后台刷新
 *  3. 后台刷新单飞：并发命中只触发一次 fn
 *  4. 后台刷新完成后缓存换成新值
 *  5. 宽限期耗尽：回退为阻塞重算（陈旧有上限）
 *  6. 后台刷新失败：旧值仍可用，进程不崩（无 unhandledRejection）
 *  7. invalidateReadCache 硬失效：旧值立刻不可见，下一次调用阻塞重算（既有语义）
 *  8. generation 守卫：失效期间完成的旧任务不得把陈旧值写回缓存
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cached, invalidateReadCache } from "../src/lib/cache.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询直到 cond 成立或超时（默认 2s），全部轮次结束都未成立则抛错 */
async function waitFor(cond: () => boolean, timeoutMs = 2_000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(stepMs);
  }
  throw new Error("waitFor 超时：条件未成立");
}

function uniqueKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

type DbgEntry = { value: unknown; expiresAt: number; staleUntil: number };
type DbgGlobal = {
  __zhxbCache?: Map<string, DbgEntry>;
  __zhxbCacheGen?: number;
};

/** 轮询等待某 key 的缓存条目变成「值=value 且未过期」的新状态（后台刷新完成） */
async function waitForFresh(key: string, value: unknown, timeoutMs = 2_000) {
  await waitFor(() => {
    const e = (globalThis as DbgGlobal).__zhxbCache?.get(key);
    return Boolean(e && e.value === value && e.expiresAt > Date.now());
  }, timeoutMs);
}

test("SWR：新鲜命中不重算（既有语义）", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-fresh");
  const fn = async () => ++calls;
  assert.equal(await cached(key, 60_000, fn), 1);
  assert.equal(await cached(key, 60_000, fn), 1);
  assert.equal(calls, 1);
});

test("SWR：TTL 过期宽限期内立即回旧值，后台刷新完成后回新值", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-stale");
  // 首调故意带 80ms 耗时制造冷缓存窗口；后续调用秒回，避免断言间隙再次过期
  const fn = async () => {
    calls++;
    if (calls === 1) await sleep(80);
    return calls;
  };
  // 宽限期显式给 5s：把「过期未耗尽」与「耗尽」两个阶段分开
  assert.equal(await cached(key, 500, fn, { staleMs: 5_000 }), 1);
  await sleep(600); // TTL(500ms) 已过，宽限期(5s)未过
  // 若调用阻塞在重算上会拿到新值 2；拿到旧值 1 即证明立即回旧值
  const stale = await cached(key, 500, fn, { staleMs: 5_000 });
  assert.equal(stale, 1, "宽限期内必须立即回旧值");
  await waitForFresh(key, 2);
  assert.equal(await cached(key, 500, fn, { staleMs: 5_000 }), 2, "后台刷新完成后必须命中新值");
});

test("SWR：宽限期内并发命中只触发一次后台刷新（单飞）", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-single");
  const fn = async () => {
    calls++;
    if (calls === 1) await sleep(60);
    return calls;
  };
  assert.equal(await cached(key, 500, fn, { staleMs: 5_000 }), 1);
  await sleep(600); // 过期
  const results = await Promise.all(
    Array.from({ length: 6 }, () => cached(key, 500, fn, { staleMs: 5_000 }))
  );
  assert.deepEqual(results, [1, 1, 1, 1, 1, 1], "并发命中都必须立即回旧值");
  await waitForFresh(key, 2);
  assert.equal(await cached(key, 500, fn, { staleMs: 5_000 }), 2, "刷新完成后命中新值");
  await sleep(100); // 给可能重复触发的刷新留出可观察窗口
  assert.equal(calls, 2, "并发命中只能触发一次后台刷新");
  assert.equal(await cached(key, 500, fn, { staleMs: 5_000 }), 2);
  assert.equal(calls, 2, "新值写入后不再重算");
});

test("SWR：宽限期耗尽后回退为阻塞重算，陈旧有上限", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-grace");
  const fn = async () => {
    calls++;
    await sleep(50);
    return calls;
  };
  assert.equal(await cached(key, 20, fn, { staleMs: 60 }), 1);
  await sleep(120); // TTL 20ms 与宽限 60ms 均已耗尽
  const started = Date.now();
  const value = await cached(key, 20, fn, { staleMs: 60 });
  assert.ok(Date.now() - started >= 40, "宽限期外必须同步等待重算，不得回旧值");
  assert.equal(value, 2);
});

test("SWR：后台刷新抛错时旧值仍可用，且不产生 unhandledRejection", async () => {
  invalidateReadCache();
  const key = uniqueKey("swr-error");
  let calls = 0;
  const fn = async () => {
    calls++;
    if (calls > 1) throw new Error("refresh boom");
    await sleep(10);
    return calls;
  };
  assert.equal(await cached(key, 30, fn, { staleMs: 5_000 }), 1);
  await sleep(60); // 过期，触发后台刷新（会抛错）
  // fn 耗时 10ms、新值本应是 2：调用立即拿到旧值 1，即证明刷新失败没有阻塞调用方
  assert.equal(await cached(key, 30, fn, { staleMs: 5_000 }), 1, "刷新失败必须继续回旧值");
  await sleep(150); // 给后台任务的 rejection 传播留出窗口（unhandledRejection 会直接判红）
  assert.equal(calls, 2, "失败的刷新确实执行过一次（并吞掉错误保留旧值）");
});

test("invalidateReadCache 硬失效：旧值立刻不可见，下一次调用阻塞重算", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-hard");
  const fn = async () => {
    calls++;
    await sleep(50);
    return calls;
  };
  assert.equal(await cached(key, 60_000, fn), 1);
  invalidateReadCache();
  const started = Date.now();
  const value = await cached(key, 60_000, fn, { staleMs: 60_000 });
  assert.ok(Date.now() - started >= 40, "硬失效后不得回旧值（即使调用方给了宽限）");
  assert.equal(value, 2);
});

test("generation 守卫：失效期间完成的旧任务不得把陈旧值写回缓存", async () => {
  invalidateReadCache();
  let calls = 0;
  const key = uniqueKey("swr-gen");
  const fn = async () => {
    calls++;
    await sleep(80);
    return calls;
  };
  // 未 await：让查询仍在执行时发生失效
  const pending = cached(key, 60_000, fn, { staleMs: 60_000 });
  invalidateReadCache();
  assert.equal(await pending, 1, "进行中的查询仍返回自己的结果");
  assert.equal(await cached(key, 60_000, fn, { staleMs: 60_000 }), 2, "失效后必须重新取数");
  assert.equal(calls, 2, "旧任务的结果不得写回缓存顶替新取数");
});

/* ---- 源码契约：SWR 接线必须真实存在（防实现漂移，锚定可执行语句本体） ---- */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(join(here, "..", rel), "utf8");

test("源码契约：ingestItems 批次结束后必须调用 prewarmHotReads（批次硬失效的访客体感兜底）", () => {
  const src = readSrc("src/lib/ingest.ts");
  // 锚定可执行语句本体：await withWriteBatch(...) 之后的下一句必须是 prewarmHotReads()
  assert.match(
    src,
    /const batch = await withWriteBatch\(\(\) => ingestItemsInner\(input\)\);\s*\n\s*prewarmHotReads\(\);\s*\n\s*return batch;/,
    "ingestItems 必须在写批次结束后调用 prewarmHotReads() 再返回"
  );
  assert.match(src, /import \{ prewarmHotReads \} from "\.\/prewarm";/);
});

test("源码契约：prewarm 必须覆盖首页五路查询（口径与 (site)/page.tsx 一致）", () => {
  const src = readSrc("src/lib/prewarm.ts");
  for (const q of [
    "listPosts({ page: 1 })",
    'rankPosts("1h")',
    "getChannels()",
    "getPlatforms()",
    "getActiveAds()",
  ]) {
    assert.ok(src.includes(q), `prewarmHotReads 必须预热 ${q}`);
  }
  assert.match(src, /void Promise\.all/);
});

test("源码契约：cached() SWR 宽限边界（默认开、可关、封顶 120s）", () => {
  const src = readSrc("src/lib/cache.ts");
  // 默认宽限 = clamp(ttl*4, 15s, 120s)：防旁路进程直写库导致无限陈旧
  assert.match(src, /Math\.min\(Math\.max\(ttlMs \* 4, 15_000\), 120_000\)/);
  // 宽限期外必须回退阻塞重算：staleUntil 判断缺一不可
  assert.match(src, /if \(staleMs > 0 && hit\.staleUntil > now\)/);
  // 后台刷新必须挂 .catch：否则 void 调用产生 unhandledRejection 崩进程
  assert.match(
    src,
    /refreshInBackground\(key, fn, ttlMs, staleMs, map, running\)\.catch\(\(\) => \{\}\)/
  );
});

test("源码契约：rankPosts 缓存键不得含分钟级 since（每分钟换键=每分钟必冷启动 830ms）", () => {
  const src = readSrc("src/lib/queries.ts");
  const m = src.match(
    /return cached\(`rank:\$\{window\}:\$\{opts\?\.excludeCjx8 \? "nc" : ""\}`, 30_000/
  );
  assert.ok(m, "rankPosts 必须使用稳定缓存键 `rank:${window}:...` 且 TTL 30s");
  // 键里不得再拼 since 分钟串（旧写法 `rank:${window}:${since.slice(0, 16)}:`）
  assert.doesNotMatch(src, /`rank:\$\{window\}:\$\{since/);
  // 同类收口：rankDeals / rankLowestPrices 也不得用分钟级 bucket 键（validator 同类扫描发现）
  assert.match(src, /cached\("deals:24h", 60_000/);
  assert.match(src, /cached\("low-price:24h", 60_000/);
  assert.doesNotMatch(src, /`(deals|low-price):24h:\$\{bucket\}`/);
});
