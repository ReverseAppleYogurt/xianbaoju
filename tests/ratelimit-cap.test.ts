import test, { after } from "node:test";
import assert from "node:assert/strict";

import { RATE_LIMIT_MAP_CAP, peekRateLimit, rateLimit } from "../src/lib/ratelimit.ts";

type Bucket = { hits: number[]; windowMs: number };
const g = globalThis as unknown as { __zhxbRl?: Map<string, Bucket> };
const saved = g.__zhxbRl;

after(() => {
  g.__zhxbRl = saved;
});

function resetStore(): Map<string, Bucket> {
  const map = new Map<string, Bucket>();
  g.__zhxbRl = map;
  return map;
}

test("限流 Map：超限时先按桶自己的窗口清过期桶", () => {
  const map = resetStore();
  const now = Date.now();
  for (let i = 0; i < RATE_LIMIT_MAP_CAP; i++) {
    map.set(`stale-${i}`, { hits: [now - 120_000], windowMs: 60_000 });
  }
  map.set("active", { hits: [now], windowMs: 60_000 });

  assert.equal(rateLimit("current", 5, 60_000).ok, true);
  assert.equal(map.size, 2, "过期桶应全部清掉，未过期桶不能被误删");
  assert.ok(map.has("current"));
  assert.ok(map.has("active"));
  assert.ok(!map.has("stale-0"));
});

test("限流 Map：全活跃时按最早访问顺序淘汰，且保留当前桶", () => {
  const map = resetStore();
  for (let i = 0; i < RATE_LIMIT_MAP_CAP; i++) {
    assert.equal(rateLimit(`old-${i}`, 5, 60_000).ok, true);
  }
  assert.equal(map.size, RATE_LIMIT_MAP_CAP);

  assert.equal(rateLimit("fresh", 5, 60_000).ok, true);
  assert.equal(map.size, RATE_LIMIT_MAP_CAP);
  assert.ok(map.has("fresh"), "当前写入的桶不能被淘汰");
  assert.ok(!map.has("old-0"), "最早写入的桶应被淘汰");
  assert.ok(map.has("old-1"));
});

test("限流 Map：peek 不新增桶", () => {
  const map = resetStore();
  assert.equal(peekRateLimit("missing", 1, 60_000), true);
  assert.equal(map.size, 0);
});

test("限流 Map：只清过期桶时 LRU 淘汰计数不变", async () => {
  const { rateLimitTrimStats } = await import("../src/lib/ratelimit.ts");
  const map = resetStore();
  const before = rateLimitTrimStats().lruEvictions;
  const now = Date.now();
  for (let i = 0; i < RATE_LIMIT_MAP_CAP; i++) {
    map.set(`stale-stats-${i}`, { hits: [now - 120_000], windowMs: 60_000 });
  }
  map.set("active-stats", { hits: [now], windowMs: 60_000 });

  assert.equal(rateLimit("current-stats", 5, 60_000).ok, true);
  assert.equal(map.size, 2, "过期桶应全部清掉，活跃桶不能被误删");
  assert.equal(
    rateLimitTrimStats().lruEvictions - before,
    0,
    "第一段按窗口清过期桶不应计入 LRU 淘汰"
  );
});

test("限流 Map：全活跃桶触发 LRU 时按实际淘汰数累加", async () => {
  const { rateLimitTrimStats } = await import("../src/lib/ratelimit.ts");
  const map = resetStore();
  const before = rateLimitTrimStats().lruEvictions;
  for (let i = 0; i < RATE_LIMIT_MAP_CAP; i++) {
    assert.equal(rateLimit(`old-stats-${i}`, 5, 60_000).ok, true);
  }
  assert.equal(map.size, RATE_LIMIT_MAP_CAP);

  assert.equal(rateLimit("fresh-stats", 5, 60_000).ok, true);
  assert.equal(map.size, RATE_LIMIT_MAP_CAP);
  assert.ok(map.has("fresh-stats"), "当前写入的桶不能被淘汰");
  assert.equal(
    rateLimitTrimStats().lruEvictions - before,
    1,
    "新增 1 个桶后应淘汰 1 个最旧桶并累加计数"
  );
});
