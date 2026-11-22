/**
 * 统计层回归：流量分类 / 去标识化 / 时区 / SQLite 往返。
 * 隔离方式与 queries.test.ts 一致：独立临时库 + closeStore() 后删库，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import Database from "better-sqlite3";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type StatModule = typeof import("../src/lib/stat.ts");
type StatRecord = import("../src/lib/stat.ts").StatRecord;
type DimensionsModule = typeof import("../src/lib/stat-dimensions.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-stat-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let stat: StatModule;
let dims: DimensionsModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ["DB_PATH", "SEED_DEMO", "STAT_VISITOR_SALT", "SITE_URL", "TZ_OFFSET"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET; // 默认 UTC+8，正是 todayStamp 要测的口径
  delete process.env.SITE_URL;
  process.env.STAT_VISITOR_SALT = "test-visitor-salt";
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  stat = await import("../src/lib/stat.ts");
  dims = await import("../src/lib/stat-dimensions.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test("classifyTraffic：utm_source 优先，值截断 120 字符", () => {
  const withUtm = new URL("https://example.com/p?utm_source=newsletter&a=1");
  assert.deepEqual(stat.classifyTraffic("https://www.baidu.com/s?wd=x", withUtm), {
    sourceType: "utm",
    source: "newsletter",
  });
  const long = "x".repeat(200);
  const longUrl = new URL(`https://example.com/p?utm_source=${long}`);
  assert.equal(stat.classifyTraffic(null, longUrl).source.length, 120);
});

test("classifyTraffic：referer 只取 hostname，query 里的 token 不落库", () => {
  const url = new URL("https://example.com/p");
  const result = stat.classifyTraffic("https://www.baidu.com/s?wd=abc&token=SECRET_TOKEN_123", url);
  assert.deepEqual(result, { sourceType: "search", source: "www.baidu.com" });
  assert.ok(!JSON.stringify(result).includes("SECRET_TOKEN_123"));
  assert.ok(!JSON.stringify(result).includes("?wd="));
});

test("classifyTraffic：无 referer / 同域判 direct，外域判 external", () => {
  const url = new URL("https://example.com/p");
  assert.deepEqual(stat.classifyTraffic(null, url), { sourceType: "direct", source: "" });
  assert.deepEqual(stat.classifyTraffic("https://example.com/other?token=abc", url), {
    sourceType: "direct",
    source: "",
  });
  process.env.SITE_URL = "https://mysite.example";
  try {
    assert.deepEqual(stat.classifyTraffic("https://mysite.example/a", url), {
      sourceType: "direct",
      source: "",
    });
  } finally {
    delete process.env.SITE_URL;
  }
  assert.deepEqual(stat.classifyTraffic("https://weibo.com/status/1", url), {
    sourceType: "external",
    source: "weibo.com",
  });
});

test("makeVisitorKey：稳定、定长、不含原始 ip/ua，按天变化", () => {
  const input = { ip: "203.0.113.42", ua: "Mozilla/5.0 TestAgent", day: "2026-01-03" };
  const a = stat.makeVisitorKey(input);
  assert.equal(a, stat.makeVisitorKey(input));
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.ok(!a.includes("203.0.113.42"));
  assert.ok(!a.includes("Mozilla"));
  assert.notEqual(a, stat.makeVisitorKey({ ...input, day: "2026-01-04" }));
});

test("todayStamp：UTC+8 墙钟时间，不受进程 TZ 影响", () => {
  assert.equal(stat.todayStamp(new Date("2026-01-02T16:30:45.000Z")), "2026-01-03 00:30:45");
  assert.equal(stat.todayStamp(new Date("2026-06-01T04:05:06.000Z")), "2026-06-01 12:05:06");
});

test("新库建表：stat_* 表与索引齐全", async () => {
  await freshDb();
  const tables = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'stat_%'"
  );
  const names = new Set(tables.map((row) => row.name));
  assert.ok(names.has("stat_events"));
  assert.ok(names.has("stat_daily"));
  const indexes = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_stat_%'"
  );
  const idx = new Set(indexes.map((row) => row.name));
  for (const name of [
    "idx_stat_events_created",
    "idx_stat_events_target",
    "idx_stat_events_visitor",
    "idx_stat_events_channel",
    "idx_stat_daily_scope",
  ]) {
    assert.ok(idx.has(name), `缺少索引 ${name}`);
  }
});

test("statSeries：未聚合的今天实时查事件表，与 aggregate-stats 口径一致", async () => {
  await freshDb();
  const today = stat.todayStamp().slice(0, 10);
  const pv = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/p/42",
    channelSlug: "deals",
    visitorKey: "u1",
    sourceType: "direct",
    source: "",
    ...over,
  });
  await stat.recordStat(pv({}));
  await stat.recordStat(pv({ targetType: "post", targetId: 42 }));
  await stat.recordStat(pv({ kind: "click", targetType: "post", targetId: 42 }));

  // 刻意不跑 rollupStatDay：stat_daily 为空，今天必须由 stat_events 实时补上
  const site = await stat.statSeries("site", 0, 1);
  assert.deepEqual(site[0], { stat_date: today, pv: 2, uv: 1, clicks: 1 });
  const channel = await stat.statSeries("channel", 0, 1);
  assert.deepEqual(channel[0], { stat_date: today, pv: 2, uv: 1, clicks: 1 });
  const post = await stat.statSeries("post", 42, 1);
  assert.deepEqual(post[0], { stat_date: today, pv: 1, uv: 1, clicks: 1 });
  const missing = await stat.statSeries("post", 43, 1);
  assert.deepEqual(missing[0], { stat_date: today, pv: 0, uv: 0, clicks: 0 });
  // 不存在的频道 id / post id=0 不能被实时查询兜底成「全部频道 / 全站」
  const noChannel = await stat.statSeries("channel", 999999, 1);
  assert.deepEqual(noChannel[0], { stat_date: today, pv: 0, uv: 0, clicks: 0 });
  const noPost = await stat.statSeries("post", 0, 1);
  assert.deepEqual(noPost[0], { stat_date: today, pv: 0, uv: 0, clicks: 0 });
});

test("SQLite 往返：recordStat → statOverview → rollupStatDay → statSeries", async () => {
  await freshDb();
  const today = stat.todayStamp().slice(0, 10);
  const pv = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/p/1",
    channelSlug: "deals",
    visitorKey: "v1",
    sourceType: "search",
    source: "baidu.com",
    ...over,
  });
  await stat.recordStat(pv({}));
  await stat.recordStat(pv({}));
  await stat.recordStat(
    pv({ path: "/", channelSlug: "", visitorKey: "v2", sourceType: "direct", source: "" })
  );
  await stat.recordStat(pv({ kind: "click", targetType: "link", targetId: 7, path: "/go/7" }));
  // 诱饵：同 target_id=42 但非 post 的 click。若 posts 查询漏掉 target_type 过滤，
  // 它会算进 post/42，下面对 posts 的精确断言即失败（与 statSeries 诱饵口径对齐）。
  await stat.recordStat(
    pv({ kind: "click", targetType: "link", targetId: 42, path: "/go/42", channelSlug: "" })
  );
  await stat.recordStat(
    pv({
      targetType: "post",
      targetId: 42,
      path: "/p/42",
      visitorKey: "v3",
      sourceType: "utm",
      source: "news",
    })
  );

  const overview = await stat.statOverview();
  assert.equal(overview.todayPv, 4);
  assert.equal(overview.todayUv, 3);
  assert.ok(overview.online >= 1);
  assert.ok(
    overview.sources.some(
      (row) => row.source_type === "search" && row.source === "baidu.com" && row.pv === 2
    )
  );
  assert.ok(
    overview.channels.some(
      (row) => row.channel_slug === "deals" && row.pv === 3 && row.clicks === 1
    )
  );
  assert.ok(!overview.channels.some((row) => row.channel_slug === ""));
  assert.deepEqual(
    overview.posts,
    [{ target_id: 42, pv: 1, clicks: 0 }],
    "内容点击维度应精确返回 post/42；诱饵 link/42 不得混入"
  );

  const rolled = await stat.rollupStatDay(today);
  assert.deepEqual(rolled, { date: today, events: 6, days: 3 });

  const site = await stat.statSeries("site", 0, 3);
  assert.equal(site.length, 3);
  assert.deepEqual(site[2], { stat_date: today, pv: 4, uv: 3, clicks: 2 });
  const channel = await stat.statSeries("channel", 0, 3);
  assert.deepEqual(channel[2], { stat_date: today, pv: 3, uv: 2, clicks: 1 });
  const post = await stat.statSeries("post", 42, 3);
  assert.deepEqual(post[2], { stat_date: today, pv: 1, uv: 1, clicks: 0 });
  const missing = await stat.statSeries("post", 43, 3);
  assert.ok(missing.every((row) => row.pv === 0 && row.uv === 0 && row.clicks === 0));

  // 幂等重算：结果完全一致
  assert.deepEqual(await stat.rollupStatDay(today), rolled);
  assert.deepEqual(await stat.statSeries("site", 0, 3), site);

  // 双路径一致性：先用独立的 SQL 读出日表产物作为期望值，再删掉日表今天的行，
  // 实时路径的结果必须与这份「独立的日表快照」一致。
  // 不能拿 rollup 后的 statSeries 当期望——它今天这一格本来就来自实时覆盖，会恒等假绿。
  type DailyRow = { scope: string; scope_id: number; pv: number; uv: number; clicks: number };
  const dailyRows = await db.all<DailyRow>(
    "SELECT scope, scope_id, pv, uv, clicks FROM stat_daily WHERE stat_date = ?",
    [today]
  );
  const pick = (scope: string, scopeId: number) => {
    const row = dailyRows.find((r) => r.scope === scope && r.scope_id === scopeId);
    return {
      stat_date: today,
      pv: Number(row?.pv ?? 0),
      uv: Number(row?.uv ?? 0),
      clicks: Number(row?.clicks ?? 0),
    };
  };
  const expectedSite = pick("site", 0);
  const expectedPost = pick("post", 42);
  const channelRows = dailyRows.filter((r) => r.scope.startsWith("channel:"));
  const expectedChannel = {
    stat_date: today,
    pv: channelRows.reduce((s, r) => s + Number(r.pv), 0),
    uv: channelRows.reduce((s, r) => s + Number(r.uv), 0),
    clicks: channelRows.reduce((s, r) => s + Number(r.clicks), 0),
  };
  assert.deepEqual(expectedSite, site[2], "日表 site 产物应等于先前统计口径");
  await db.run("DELETE FROM stat_daily WHERE stat_date = ?", [today]);
  const liveSite = await stat.statSeries("site", 0, 3);
  const liveChannel = await stat.statSeries("channel", 0, 3);
  assert.deepEqual(liveSite[2], expectedSite, "site 实时口径应等于独立读取的日表产物");
  assert.deepEqual(liveChannel[2], expectedChannel, "channel 逐桶求和应等于日表产物");

  // 诱饵：同 target_id 但非 post 的事件。若实时 post 查询漏掉 target_type 过滤，
  // 这条会被算进 post/42，下面断言即失败（变异敏感，防止假绿）。
  await stat.recordStat(pv({ targetType: "link", targetId: 42, path: "/go/42", channelSlug: "" }));
  const livePost = await stat.statSeries("post", 42, 3);
  assert.deepEqual(
    livePost[2],
    expectedPost,
    "post 实时口径应等于日表产物，且排除同 id 的非 post 事件"
  );
});

test("口径固化：只有 click 没有 pageview 的访客不进 UV（日表/实时一致）", async () => {
  await freshDb();
  const today = stat.todayStamp().slice(0, 10);
  const rec = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v1",
    sourceType: "direct",
    source: "",
    ...over,
  });
  // 一个真实浏览者（deals 频道 + post/42）与一个「只在频道点击、从不浏览」的访客
  await stat.recordStat(
    rec({
      channelSlug: "deals",
      targetType: "post",
      targetId: 42,
      path: "/p/42",
      visitorKey: "viewer",
    })
  );
  await stat.recordStat(
    rec({
      kind: "click",
      channelSlug: "deals",
      targetType: "post",
      targetId: 42,
      path: "/go/1",
      visitorKey: "clicker",
    })
  );

  const overview = await stat.statOverview();
  assert.equal(overview.todayUv, 1, "只点击的访客不应计入全站 UV");
  assert.equal(overview.todayPv, 1, "click 只进 clicks，不进 pv");
  assert.deepEqual(await stat.statSeries("channel", 0, 1), [
    { stat_date: today, pv: 1, uv: 1, clicks: 1 },
  ]);
  assert.deepEqual(await stat.statSeries("post", 42, 1), [
    { stat_date: today, pv: 1, uv: 1, clicks: 1 },
  ]);

  await stat.rollupStatDay(today);
  const rows = await db.all<{
    scope: string;
    scope_id: number;
    pv: number;
    uv: number;
    clicks: number;
  }>("SELECT scope, scope_id, pv, uv, clicks FROM stat_daily WHERE stat_date = ?", [today]);
  const channelDaily = rows.filter((r) => r.scope.startsWith("channel:"));
  assert.equal(
    channelDaily.reduce((s, r) => s + Number(r.uv), 0),
    1,
    "日表 channel UV 必须同样排除只点击的访客"
  );
  const postDaily = rows.find((r) => r.scope === "post" && r.scope_id === 42);
  assert.equal(Number(postDaily?.uv ?? -1), 1, "日表 post UV 必须同样排除只点击的访客");
});

test("空表：三个查询接口返回 0 / 空数组，不报错", async () => {
  await freshDb();
  const overview = await stat.statOverview();
  assert.equal(overview.todayPv, 0);
  assert.equal(overview.todayUv, 0);
  assert.equal(overview.online, 0);
  assert.deepEqual(overview.sources, []);
  assert.deepEqual(overview.channels, []);
  assert.deepEqual(overview.posts, []);
  const series = await stat.statSeries("site", 0, 7);
  assert.equal(series.length, 7);
  assert.ok(series.every((row) => row.pv === 0 && row.uv === 0 && row.clicks === 0));
  const today = stat.todayStamp().slice(0, 10);
  assert.deepEqual(await stat.rollupStatDay(today), { date: today, events: 0, days: 0 });
});

test("recordStat：字符串字段截断；写失败只 warn 不抛", async () => {
  await freshDb();
  await stat.recordStat({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: `/${"x".repeat(900)}`,
    channelSlug: "c".repeat(300),
    visitorKey: "k".repeat(100),
    sourceType: "external",
    source: "s".repeat(300),
  });
  const row = await db.one<{
    path: string;
    channel_slug: string;
    visitor_key: string;
    source: string;
  }>("SELECT path, channel_slug, visitor_key, source FROM stat_events LIMIT 1");
  assert.equal(row?.path.length, 512);
  assert.equal(row?.channel_slug.length, 120);
  assert.equal(row?.visitor_key.length, 64);
  assert.equal(row?.source.length, 120);

  await db.run("DROP TABLE stat_events");
  await stat.recordStat({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "k",
    sourceType: "direct",
    source: "",
  }); // 不应 reject
});

test("老库升级：SCHEMA_SQL 不会在 v11 补列前给 stat_events 建 ip_label 索引", async () => {
  const schema = await import("../src/lib/schema.ts");
  const old = new Database(":memory:");
  // 模拟 v10 老库：stat_events 存在但没有 device/region/ip_label 三列
  old.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL DEFAULT '', channel_slug TEXT NOT NULL DEFAULT '',
    visitor_key TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL DEFAULT 'direct',
    source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`);
  // db.ts 的真实顺序：先 SCHEMA_SQL，后 runMigrations。这一步必须在老库上不抛错
  assert.doesNotThrow(() => old.exec(schema.SCHEMA_SQL));
  const idx = old
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_stat_events_ip_label'"
    )
    .all() as Array<{ name: string }>;
  assert.equal(idx.length, 0, "SCHEMA_SQL 不该在补列前建依赖 ip_label 的索引");
  const postIdx = (schema.POST_DEFAULTS_INDEX_SQL.match(/idx_stat_events_ip_label/g) ?? []).length;
  assert.equal(postIdx, 1, "ip_label 索引必须在 POST_DEFAULTS_INDEX_SQL（迁移后）建立且仅一次");
  old.close();
});

test("stat-dimensions：设备/地域/脱敏 IP 均为粗分，不回显原文", () => {
  assert.equal(dims.classifyDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"), "mobile");
  assert.equal(dims.classifyDevice("Mozilla/5.0 (iPad; CPU OS 17_0)"), "tablet");
  assert.equal(dims.classifyDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "desktop");
  assert.equal(dims.classifyDevice(""), "other");

  assert.equal(dims.classifyRegion("10.0.0.1"), "local");
  assert.equal(dims.classifyRegion("local"), "local");
  assert.equal(dims.classifyRegion("61.135.123.45"), "huabei");
  assert.equal(dims.classifyRegion("8.8.8.8"), "unknown");
  assert.equal(dims.classifyRegion(""), "unknown");

  assert.equal(dims.maskIpLabel("61.135.123.45"), "61.135.123.*");
  assert.equal(dims.maskIpLabel("2001:db8:abcd::1"), "2001:db8::");
  assert.equal(dims.maskIpLabel("local"), "");
  assert.ok(!dims.maskIpLabel("61.135.123.45").includes("45"));
});

test("statDimensions：设备/地域/在线 IP/重复登录往返与去重口径", async () => {
  await freshDb();
  const base: StatRecord = {
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v1",
    sourceType: "direct",
    source: "",
  };
  for (const item of [
    { ...base, device: "mobile", region: "huadong", ipLabel: "1.2.3.*", visitorKey: "v1" },
    { ...base, device: "mobile", region: "huadong", ipLabel: "1.2.3.*", visitorKey: "v2" },
    { ...base, device: "desktop", region: "huanan", ipLabel: "5.6.7.*", visitorKey: "v3" },
  ]) {
    await stat.recordStat(item);
  }
  const result = await stat.statDimensions();
  assert.deepEqual(result.devices, [
    { label: "mobile", pv: 2 },
    { label: "desktop", pv: 1 },
  ]);
  assert.deepEqual(result.regions, [
    { label: "huadong", pv: 2 },
    { label: "huanan", pv: 1 },
  ]);
  const ip = result.onlineIps.find((row) => row.label === "1.2.3.*");
  assert.equal(ip?.hits, 2);
  assert.equal(ip?.visitors, 2);
  assert.ok(result.onlineIps.length <= 10, "在线 IP 必须封顶 10 条");

  // 同一 IP 段 2 次登录（不同 visitorKey）算重复；单人登录 1 次不算
  for (const visitorKey of ["v1", "v2"]) {
    await stat.recordStat({
      ...base,
      kind: "login",
      visitorKey,
      ipLabel: "9.9.9.*",
    });
  }
  await stat.recordStat({ ...base, kind: "login", visitorKey: "v3", ipLabel: "8.8.8.*" });
  const after = await stat.statDimensions();
  assert.equal(after.repeatLogins.total, 1);
  assert.deepEqual(after.repeatLogins.rows, [{ label: "9.9.9.*", logins: 2, visitors: 2 }]);
});

test("recordStat 第二参数 ip：仅 pageview 精确省市，事件对象不含完整 IP", async () => {
  await freshDb();
  const base: StatRecord = {
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "geo-v1",
    sourceType: "direct",
    source: "",
    region: "huadong",
  };
  const event = { ...base };
  await stat.recordStat(event, "120.24.78.68");
  assert.deepEqual(
    Object.keys(event).sort(),
    [
      "channelSlug",
      "kind",
      "path",
      "region",
      "source",
      "sourceType",
      "targetId",
      "targetType",
      "visitorKey",
    ].sort(),
    "事件对象不得被写入 ip 字段"
  );
  assert.equal(event.region, "huadong", "不应回写事件对象");

  const dims = await stat.statDimensions();
  assert.deepEqual(dims.regions, [{ label: "广东省|深圳市", pv: 1 }]);

  // 非 pageview 不做精确解析（click/login 保留大区），无 IP 时保留原值
  await stat.recordStat({ ...base, kind: "click", visitorKey: "geo-v2" }, "120.24.78.68");
  await stat.recordStat({ ...base, visitorKey: "geo-v3" });
  const after = await stat.statDimensions();
  // statDimensions 只统计 pageview：click 不计入地域面板，故 huadong 只来自无 IP 的那条 PV
  assert.ok(after.regions.some((r) => r.label === "huadong" && r.pv === 1));
});
