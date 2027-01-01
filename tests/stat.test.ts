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
  for (const key of [
    "DB_PATH",
    "SEED_DEMO",
    "STAT_VISITOR_SALT",
    "SITE_URL",
    "TZ_OFFSET",
    "ADMIN_ALLOWED_IPS",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET; // 默认 UTC+8，正是 todayStamp 要测的口径
  delete process.env.SITE_URL;
  delete process.env.ADMIN_ALLOWED_IPS;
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

test("makePageviewVisitorKey：按设备大类去重、完整 UA 不落库、按天变化", () => {
  const input = { ip: "203.0.113.42", device: "desktop", day: "2026-01-03" };
  const a = stat.makePageviewVisitorKey(input);
  // 同 ip + 同 device + 同 day → 同键（UA 轮换不再放大 UV）
  assert.equal(a, stat.makePageviewVisitorKey(input));
  // 不同设备大类 → 不同键
  assert.notEqual(a, stat.makePageviewVisitorKey({ ...input, device: "mobile" }));
  // 仍是 32 位 hex 摘要，device 原文不出现在键里
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.ok(!a.includes(input.device));
  // 按天轮换
  assert.notEqual(a, stat.makePageviewVisitorKey({ ...input, day: "2026-01-04" }));
  // 对照：通用 makeVisitorKey 仍按完整 UA 区分，语义未被专用键污染
  const fullUa = { ip: input.ip, ua: "Mozilla/5.0 Chrome/122", day: input.day };
  assert.notEqual(
    stat.makeVisitorKey(fullUa),
    stat.makeVisitorKey({ ...fullUa, ua: "Mozilla/5.0 Safari/605" })
  );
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

test("rollupStatDay：DELETE 与三条 INSERT 同事务，第二/三条 INSERT 失败整体回滚", async () => {
  await freshDb();
  const date = "2026-11-15";
  const createdAt = `${date} 09:00:00`;
  // 让三条 INSERT（site / channel / post）各至少产出一行
  await db.run(
    `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
       source_type, source, created_at) VALUES
       ('pageview', 'post', 42, '/p/42', 'deals', 'v1', 'direct', '', ?),
       ('pageview', 'post', 42, '/p/42', 'deals', 'v1', 'direct', '', ?),
       ('click', 'post', 42, '/go/42', 'deals', 'v2', 'direct', '', ?),
       ('pageview', 'site', 0, '/', 'tech', 'v3', 'direct', '', ?)`,
    [createdAt, createdAt, createdAt, createdAt]
  );
  // 预置当天完整 stat_daily（数值与重算结果不同，能抓出任何半写）+ 另一天对照行
  await db.run(
    `INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks) VALUES
       (?, 'site', 0, 99, 88, 77),
       (?, 'channel:deals', 0, 11, 7, 5),
       (?, 'post', 42, 6, 4, 3),
       (?, 'post', 99, 2, 2, 0),
       ('2026-11-14', 'site', 0, 10, 8, 1)`,
    [date, date, date, date]
  );
  type DailyRow = {
    stat_date: string;
    scope: string;
    scope_id: number;
    pv: number;
    uv: number;
    clicks: number;
  };
  const snapshot = () =>
    db.all<DailyRow>(
      "SELECT stat_date, scope, scope_id, pv, uv, clicks FROM stat_daily ORDER BY stat_date, scope, scope_id"
    );
  const before = await snapshot();
  assert.equal(before.length, 5);

  // 临时触发器注入异常：分别命中第二条（channel）与第三条（post）INSERT，不改生产函数签名
  for (const [trigger, when, message] of [
    ["inject_rollup_channel", "NEW.scope LIKE 'channel:%'", "inject channel insert failure"],
    ["inject_rollup_post", "NEW.scope = 'post'", "inject post insert failure"],
  ] as const) {
    await db.run(
      `CREATE TEMP TRIGGER ${trigger} AFTER INSERT ON stat_daily
       WHEN ${when} BEGIN SELECT RAISE(ABORT, '${message}'); END`
    );
    try {
      await assert.rejects(() => stat.rollupStatDay(date), new RegExp(message));
      assert.deepEqual(await snapshot(), before, `${message}：stat_daily 必须与调用前逐行一致`);
    } finally {
      await db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
    }
  }

  // 正常路径结果与旧实现三条 INSERT 完全一致，且幂等重算无副作用
  const expected = { date, events: 4, days: 4 };
  const expectedRows: DailyRow[] = [
    { stat_date: "2026-11-14", scope: "site", scope_id: 0, pv: 10, uv: 8, clicks: 1 },
    { stat_date: date, scope: "channel:deals", scope_id: 0, pv: 2, uv: 1, clicks: 1 },
    { stat_date: date, scope: "channel:tech", scope_id: 0, pv: 1, uv: 1, clicks: 0 },
    { stat_date: date, scope: "post", scope_id: 42, pv: 2, uv: 1, clicks: 1 },
    { stat_date: date, scope: "site", scope_id: 0, pv: 3, uv: 2, clicks: 1 },
  ];
  assert.deepEqual(await stat.rollupStatDay(date), expected);
  assert.deepEqual(await snapshot(), expectedRows);
  assert.deepEqual(await stat.rollupStatDay(date), expected);
  assert.deepEqual(await snapshot(), expectedRows);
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

test("v12-v16 老库升级：v11 结构逐列补齐后 recordStat 可写入，半列库不会崩溃", async () => {
  const migrations = await import("../src/lib/migrations.ts");
  const chain = [12, 13, 14, 15, 16].map((v) => {
    const m = migrations.MIGRATIONS.find((x) => x.version === v);
    assert.ok(m, `缺少 v${v} 迁移`);
    return m!;
  });
  // guard 只调 db.run("SELECT ...")。better-sqlite3 原生实例没有 .run（compat 层才有），
  // 直接传会在 guard 里抛 TypeError 被 catch 吞成 false——必须包一层 compat 形状；
  // 类型上 MIGRATIONS 沿用 sql.js 的 Database 签名，这里断言后调用
  const compat = (d: InstanceType<typeof Database>) =>
    ({ run: (sql: string) => d.exec(sql) }) as unknown;
  const asGuard = (g: unknown) => g as unknown as (d: unknown) => boolean;

  // v11 已升级库：无 v12-v16 五列 → 五条迁移依次执行 → INSERT 18 列成功（ip_full 由 v33 手工补）
  const old = new Database(":memory:");
  old.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL DEFAULT '', channel_slug TEXT NOT NULL DEFAULT '',
    visitor_key TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL DEFAULT 'direct',
    source TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '', ip_label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL)`);
  for (const m of chain) {
    assert.equal(asGuard(m.guard)(compat(old)), false, `v${m.version} 应触发`);
    for (const sql of m.sql) old.exec(sql);
    // 补列后逐条迁移幂等：同一列再触发 guard 应跳过
    assert.equal(asGuard(m.guard)(compat(old)), true, `v${m.version} 补列后应跳过`);
  }
  // v33 的 ip_full 由独立迁移补；本夹具只测 v12-v16，手工补列后走完整 INSERT 形态
  old.exec(`ALTER TABLE stat_events ADD COLUMN ip_full TEXT NOT NULL DEFAULT ''`);
  // 补列后 INSERT 18 列必须成功（缺列会静默失败让统计归零，这是 guard 的存在意义）
  assert.doesNotThrow(() => {
    old
      .prepare(
        `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
         source_type, source, device, region, ip_label, ip_full, visitor_stable, extra,
         device_model, device_os, device_browser, created_at)
       VALUES ('pageview', 'site', 0, '/', '', 'v', 'direct', '', 'desktop', '', '', '1.2.3.4', 's', '',
         'SM-G991B', 'Android 13', 'Chrome 120', '2026-11-23 08:00:00')`
      )
      .run();
  });
  const storedIp = old.prepare("SELECT ip_full FROM stat_events").get() as { ip_full: string };
  assert.equal(storedIp.ip_full, "1.2.3.4");
  old.close();

  // 半列库（手工只补了 extra）：v12 补 visitor_stable、v13 跳过 extra——单列迁移各管各列，
  // 任何顺序都不会 duplicate column 崩溃启动（终审抓过合并迁移的这个坑）
  const half = new Database(":memory:");
  half.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target_type TEXT NOT NULL,
    target_id INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '',
    channel_slug TEXT NOT NULL DEFAULT '', visitor_key TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL DEFAULT 'direct', source TEXT NOT NULL DEFAULT '',
    device TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '',
    ip_label TEXT NOT NULL DEFAULT '', extra TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL)`);
  assert.equal(asGuard(chain[0].guard)(compat(half)), false, "缺 visitor_stable 应触发 v12");
  for (const sql of chain[0].sql) half.exec(sql);
  assert.equal(asGuard(chain[1].guard)(compat(half)), true, "已有 extra 应跳过 v13");
  half.close();
});

test("v33 迁移：新库直建 ip_full，老库补列可读，半列库与 guard 幂等", async () => {
  const migrations = await import("../src/lib/migrations.ts");
  const found = migrations.MIGRATIONS.find((x) => x.version === 33);
  assert.ok(found, "缺少 v33 迁移");
  const m = found!;
  const compat = (d: InstanceType<typeof Database>) =>
    ({ run: (sql: string) => d.exec(sql) }) as unknown;
  const asGuard = (g: unknown) => g as unknown as (d: unknown) => boolean;

  await freshDb();
  const columns = await db.all<{ name: string }>("PRAGMA table_info(stat_events)");
  assert.ok(
    columns.some((c) => c.name === "ip_full"),
    "新库建表必须包含 ip_full"
  );
  const fullIndexes = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%ip_full%'"
  );
  assert.deepEqual(fullIndexes, [], "ip_full 不需要索引");

  // v32 老库：有 stat_events 但无 ip_full → guard 触发 → 补列后可读、guard 幂等
  const old = new Database(":memory:");
  old.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL DEFAULT '', channel_slug TEXT NOT NULL DEFAULT '',
    visitor_key TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL DEFAULT 'direct',
    source TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '', ip_label TEXT NOT NULL DEFAULT '',
    visitor_stable TEXT NOT NULL DEFAULT '', extra TEXT NOT NULL DEFAULT '',
    device_model TEXT NOT NULL DEFAULT '', device_os TEXT NOT NULL DEFAULT '',
    device_browser TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`);
  assert.equal(asGuard(m.guard)(compat(old)), false, "缺 ip_full 应触发 v33");
  for (const sql of m.sql) old.exec(sql);
  assert.equal(asGuard(m.guard)(compat(old)), true, "补列后应跳过 v33");
  old.exec(
    `INSERT INTO stat_events (kind, target_type, created_at)
     VALUES ('pageview', 'site', '2026-12-03 08:00:00')`
  );
  const empty = old.prepare("SELECT ip_full FROM stat_events ORDER BY id DESC LIMIT 1").get() as {
    ip_full: string;
  };
  assert.equal(empty.ip_full, "", "老数据补列后默认值应为空串，查询回退脱敏段");
  old.exec(
    `INSERT INTO stat_events (kind, target_type, ip_full, created_at)
     VALUES ('pageview', 'site', '203.0.113.9', '2026-12-03 08:00:00')`
  );
  const stored = old.prepare("SELECT ip_full FROM stat_events WHERE ip_full <> ''").get() as {
    ip_full: string;
  };
  assert.equal(stored.ip_full, "203.0.113.9", "补列后完整 IP 可读");
  old.close();

  // 半列库（手工已加 ip_full）：guard 跳过 ALTER，不会 duplicate column 崩溃
  const half = new Database(":memory:");
  half.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target_type TEXT NOT NULL,
    ip_full TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`);
  assert.equal(asGuard(m.guard)(compat(half)), true, "已有 ip_full 的半列库应跳过 v33");
  assert.doesNotThrow(() => {
    if (!asGuard(m.guard)(compat(half))) for (const sql of m.sql) half.exec(sql);
  });
  half.close();
  await freshDb();
});

test("parseDeviceDetail：典型 UA 解析到型号/系统/浏览器主版本", () => {
  const p = dims.parseDeviceDetail;
  // 微信内嵌（Android 真实型号 + 壳优先于 Chrome）
  const wechat = p(
    "Mozilla/5.0 (Linux; Android 13; HUAWEI P60 Build/HUAWEIP60; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.49"
  );
  assert.deepEqual(wechat, { model: "HUAWEI P60", os: "Android 13", browser: "微信 8" });
  // iPhone 冻结 UA：型号只有 iPhone，Safari 取 Version/
  const iphone = p(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
  );
  assert.deepEqual(iphone, { model: "iPhone", os: "iOS 17", browser: "Safari 17" });
  // Windows Edge（Edg/ 无 e）
  const edge = p(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.2478.51"
  );
  assert.deepEqual(edge, { model: "", os: "Windows", browser: "Edge 124" });
  // 新版安卓 Chrome 冻结 UA：型号 K 被跳过
  const frozen = p(
    "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
  );
  assert.deepEqual(frozen, { model: "", os: "Android 14", browser: "Chrome 120" });
  // QQ 浏览器壳
  const qq = p(
    "Mozilla/5.0 (Linux; U; Android 12; zh-CN; V2242A Build/SP1A.210812.011) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 Quark/6.2.4 Mobile Safari/537.36"
  );
  assert.equal(qq.browser, "夸克 6");
  assert.equal(qq.model, "V2242A");
  assert.equal(qq.os, "Android 12");
  // 空值与占位
  assert.deepEqual(p(""), { model: "", os: "", browser: "" });
  assert.deepEqual(p("local"), { model: "", os: "", browser: "" });
  assert.deepEqual(p("Googlebot/2.1"), { model: "", os: "", browser: "" });
  // Mac 桌面浏览器（Chrome 也带 Safari/ 令牌）：不得误标「iPad (疑似)」（评审抓过的误标）
  const macChrome = p(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  );
  assert.deepEqual(macChrome, { model: "", os: "macOS", browser: "Chrome 124" });
  const macSafari = p(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"
  );
  assert.deepEqual(macSafari, { model: "", os: "macOS", browser: "Safari 17" });
  // iPad UA（带 iPad 字样）
  const ipad = p(
    "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
  );
  assert.deepEqual(ipad, { model: "iPad", os: "iPadOS 17", browser: "Safari 17" });
  // Linux 桌面（os 榜的 Linux 类目）
  const linux = p(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36"
  );
  assert.deepEqual(linux, { model: "", os: "Linux", browser: "Chrome 121" });
  // 手机 QQ IM App 的 QQ/8.9 不得记成 QQ浏览器（评审抓过的误配）
  const qqIm = p(
    "Mozilla/5.0 (Linux; Android 12; V2242A Build/SP1A.210812.011) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.4896.58 Mobile Safari/537.36 QQ/8.9.83"
  );
  assert.equal(qqIm.browser, "Chrome 100");
  // 隐私红线（循环守护）：全部样本的三列不含 UA 原文特征
  const samples = [wechat, iphone, edge, frozen, qq, macChrome, macSafari, ipad, linux, qqIm];
  for (const d of samples) {
    for (const part of [d.model, d.os, d.browser]) {
      assert.equal(part.includes("("), false, `不得含括号：${part}`);
      assert.equal(part.includes("Mozilla"), false, `不得含 Mozilla：${part}`);
      assert.equal(part.includes("Build/"), false, `不得含 Build/：${part}`);
      assert.equal(part.includes("."), false, `只留主版本无小数点：${part}`);
      assert.ok(part.length <= 32, `长度 clip：${part}`);
    }
  }
  assert.ok(samples.length >= 10, "样本覆盖不足");
});

test("mergeClientHints：ch 覆盖优先级与 Windows 10/11 判定", () => {
  const p = dims.parseDeviceDetail;
  const m = dims.mergeClientHints;
  // 安卓冻结 UA + ch 真实型号 → model 被覆盖（去引号）
  const frozen = p(
    "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
  );
  const withModel = m(frozen, { model: '"HUAWEI P60 Pro"' });
  assert.deepEqual(withModel, { model: "HUAWEI P60 Pro", os: "Android 14", browser: "Chrome 120" });
  // Windows 10/11：platform-version 13+ → Win11；1-12 → Win10；缺失 → 保持 "Windows"
  const winUa =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  assert.equal(m(p(winUa), { platform: "Windows", platformVersion: "15.0.0" }).os, "Windows 11");
  assert.equal(m(p(winUa), { platform: "Windows", platformVersion: "10.0.0" }).os, "Windows 10");
  assert.equal(m(p(winUa), { platform: "Windows", platformVersion: "0.0.0" }).os, "Windows");
  assert.equal(m(p(winUa), { platform: "Windows", platformVersion: '"bad"' }).os, "Windows");
  // 平台不匹配不覆盖（ch 说 Windows 但 UA 是 Mac）
  const macUa = p(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  );
  assert.equal(m(macUa, { platform: "Windows", platformVersion: "15.0.0" }).os, "macOS");
  // 非 Windows 平台的 platformVersion 一律不用（不翻新 Android/iOS 口径）
  const android = p(
    "Mozilla/5.0 (Linux; Android 13; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
  );
  const merged = m(android, { platform: "Android", platformVersion: "34.0.0" });
  assert.equal(merged.os, "Android 13");
  // ch 为空 = 恒等（纯 HTTP 部署形态）
  assert.deepEqual(m(frozen, {}), frozen);
  // ch 超长型号截断 32 + 引号清洗
  assert.equal(m(frozen, { model: '"' + "Y".repeat(40) + '"' }).model, "Y".repeat(32));
  // 隐私红线：含 UA 结构特征的 ch 值直接拒绝（保留 UA 解析结果），引号被剥离
  const bad = m(frozen, { model: '"(Mozilla) P60" ' });
  assert.equal(bad.model, "", "含括号/Mozilla 的伪造值应整体拒绝");
  assert.equal(m(frozen, { model: '"P60 (2023)"' }).model, "", "含括号即拒绝");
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
    ipLabel: "1.2.3.*",
  };
  const event = { ...base };
  await stat.recordStat(event, "120.24.78.68");
  assert.deepEqual(
    Object.keys(event).sort(),
    [
      "channelSlug",
      "ipLabel",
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
  assert.ok(!JSON.stringify(event).includes("120.24.78.68"), "事件对象不得含完整 IP");
  const row = await db.one<{ ip_full: string; ip_label: string }>(
    "SELECT ip_full, ip_label FROM stat_events WHERE visitor_key = 'geo-v1'"
  );
  assert.equal(row?.ip_full, "120.24.78.68", "完整 IP 仅落 stat_events.ip_full");
  assert.equal(row?.ip_label, "1.2.3.*", "脱敏段仍保留");

  const dims = await stat.statDimensions();
  assert.deepEqual(dims.regions, [{ label: "广东省|深圳市", pv: 1 }]);

  // 非 pageview 不做精确解析（click/login 保留大区），无 IP 时保留原值
  await stat.recordStat({ ...base, kind: "click", visitorKey: "geo-v2" }, "120.24.78.68");
  await stat.recordStat({ ...base, visitorKey: "geo-v3" });
  const after = await stat.statDimensions();
  // statDimensions 只统计 pageview：click 不计入地域面板，故 huadong 只来自无 IP 的那条 PV
  assert.ok(after.regions.some((r) => r.label === "huadong" && r.pv === 1));

  // 异常超长来源 IP 只写 clip(64)，不影响事件对象口径
  await stat.recordStat(
    { ...base, kind: "click", visitorKey: "geo-clip", ipLabel: "9.9.9.*" },
    "9".repeat(100)
  );
  const clipped = await db.one<{ ip_full: string }>(
    "SELECT ip_full FROM stat_events WHERE visitor_key = 'geo-clip'"
  );
  assert.equal(clipped?.ip_full, "9".repeat(64), "ip_full 必须 clip 到 64 字符");
});

test("recordStat：所有 kind 统一排除本机/admin 来源，不传 IP 与公网 IP 仍写入", async () => {
  // 守住 KINDS 白名单：未来新增 kind 必须同步进入本用例，不能悄悄绕过统一排除。
  const statSrc = fs.readFileSync(new URL("../src/lib/stat.ts", import.meta.url), "utf8");
  const kindsBlock = statSrc.match(/const KINDS = new Set<string>\(\[([\s\S]*?)\]\);/);
  assert.ok(kindsBlock, "stat.ts 必须保留 KINDS 白名单");
  const whitelist = [...kindsBlock[1].matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
  const kinds: Array<StatRecord["kind"]> = [
    "pageview",
    "click",
    "dwell",
    "login",
    "ui_click",
    "crawler",
    "sec",
    "view_confirm",
    "engage",
  ];
  assert.deepEqual(whitelist, kinds, "KINDS 白名单变化时必须同步扩充排除用例");

  const fn = statSrc.match(/export async function recordStat\([\s\S]*?\n\}/);
  assert.ok(fn, "找不到 recordStat 函数体");
  const guardIdx = fn[0].indexOf("isExcludedStatIp(");
  const geoIdx = fn[0].indexOf("lookupProvinceCity(");
  const insertIdx = fn[0].indexOf("INSERT INTO stat_events");
  assert.ok(
    guardIdx >= 0 && guardIdx < geoIdx && guardIdx < insertIdx,
    "来源排除必须在 GeoIP 查表与写库之前"
  );
  assert.match(
    fn[0],
    /if \(isExcludedStatIp\(ip \?\? "", process\.env\.ADMIN_ALLOWED_IPS\)\) return;/
  );

  await freshDb();
  const countEvents = async (): Promise<number> =>
    Number((await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM stat_events"))?.c ?? 0);
  const base: StatRecord = {
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "",
    sourceType: "direct",
    source: "",
    // 非大区值，避免 pageview 触发 GeoIP 查表拖慢用例
    region: "test-region",
  };
  const eventFor = (kind: StatRecord["kind"]): StatRecord => ({
    ...base,
    kind,
    visitorKey: `ip-exclude-${kind}`,
  });

  const previous = process.env.ADMIN_ALLOWED_IPS;
  const adminIp = "203.0.113.8";
  const publicIp = "198.51.100.42";
  process.env.ADMIN_ALLOWED_IPS = adminIp;
  try {
    const before = await countEvents();
    for (const kind of kinds) {
      await stat.recordStat(eventFor(kind), "127.0.0.1");
      await stat.recordStat(eventFor(kind), adminIp);
    }
    assert.equal(await countEvents(), before, "本机/管理员 IP 的所有 kind 都不得新增 stat_events");
    assert.deepEqual(
      await db.all<{ ip_full: string }>("SELECT ip_full FROM stat_events WHERE ip_full IN (?, ?)", [
        "127.0.0.1",
        adminIp,
      ]),
      [],
      "排除 IP 不得写入 ip_full"
    );

    for (const kind of kinds) {
      await stat.recordStat(eventFor(kind), publicIp);
      await stat.recordStat(eventFor(kind));
      await stat.recordStat(eventFor(kind), "");
    }
    assert.equal(
      await countEvents(),
      before + kinds.length * 3,
      "公网 IP、不传 IP 与空串 IP 必须仍能写入，不能一刀切"
    );
    const stored = await db.all<{ kind: string }>("SELECT kind FROM stat_events ORDER BY rowid");
    assert.deepEqual(
      [...new Set(stored.map((row) => row.kind))].sort(),
      [...kinds].sort(),
      "每个 kind 都必须有写入，确认白名单逐一覆盖"
    );
  } finally {
    if (previous === undefined) delete process.env.ADMIN_ALLOWED_IPS;
    else process.env.ADMIN_ALLOWED_IPS = previous;
  }
});

test("makeStableVisitorKey：同周稳定、跨周轮换、与按天键不同", () => {
  const k1 = stat.makeStableVisitorKey({ ip: "1.2.3.4", ua: "UA" });
  const k2 = stat.makeStableVisitorKey({ ip: "1.2.3.4", ua: "UA" });
  assert.equal(k1, k2, "同周同 ip|ua 必须同键");
  assert.equal(k1.length, 32);
  const daily = stat.makeVisitorKey({ ip: "1.2.3.4", ua: "UA", day: "2026-11-23" });
  assert.notEqual(k1, daily, "稳定键与日键口径隔离");
  // 不同 ip/ua 必须不同键（碰撞会让留存虚高）
  assert.notEqual(k1, stat.makeStableVisitorKey({ ip: "1.2.3.5", ua: "UA" }));
  assert.notEqual(k1, stat.makeStableVisitorKey({ ip: "1.2.3.4", ua: "UA2" }));
});

test("设备明细往返：型号/系统/浏览器三榜 + 无明细计数", async () => {
  await freshDb();
  const pv = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v-default",
    sourceType: "direct",
    source: "",
    ...over,
  });
  await stat.recordStat(
    pv({
      visitorKey: "d1",
      deviceModel: "SM-G991B",
      deviceOs: "Android 13",
      deviceBrowser: "Chrome 120",
    })
  );
  await stat.recordStat(
    pv({
      visitorKey: "d2",
      deviceModel: "iPhone",
      deviceOs: "iOS 17",
      deviceBrowser: "Safari 17",
    })
  );
  // 老数据形态（v16 前写入的行无明细字段）
  await stat.recordStat(pv({ visitorKey: "d3" }));
  // 超长型号被 clip 到 32 字符
  await stat.recordStat(
    pv({
      visitorKey: "d4",
      deviceModel: "X".repeat(40),
      deviceOs: "Android 12",
      deviceBrowser: "夸克 6",
    })
  );
  const detail = await stat.statDeviceDetail();
  // pv 并列时按 label 字典序（BINARY）：大写 < 小写
  assert.deepEqual(detail.models, [
    { label: "SM-G991B", pv: 1 },
    { label: "X".repeat(32), pv: 1 },
    { label: "iPhone", pv: 1 },
  ]);
  assert.deepEqual(detail.oses, [
    { label: "Android 12", pv: 1 },
    { label: "Android 13", pv: 1 },
    { label: "iOS 17", pv: 1 },
  ]);
  assert.deepEqual(detail.browsers, [
    { label: "Chrome 120", pv: 1 },
    { label: "Safari 17", pv: 1 },
    { label: "夸克 6", pv: 1 },
  ]);
  assert.equal(detail.unknown, 1, "只有老数据形态那条无明细");
  // 类目数 ≤10 → others 全 null（三榜就是全量）
  assert.deepEqual(detail.others, { models: null, oses: null, browsers: null });
});

test("设备明细「其他 N 类」合并行：超过 10 类时 TOP10 之外的 PV 聚合", async () => {
  await freshDb();
  // 注入 13 个不同型号，各 1 条 PV（前 3 条各 2 条 PV 拉开排序）
  for (let i = 0; i < 13; i++) {
    const model = i < 3 ? `TOP${i}` : `LONGTAIL${i}`;
    const times = i < 3 ? 2 : 1;
    for (let t = 0; t < times; t++) {
      await stat.recordStat({
        kind: "pageview",
        targetType: "site",
        targetId: 0,
        path: "/",
        channelSlug: "",
        visitorKey: `o${i}-${t}`,
        sourceType: "direct",
        source: "",
        deviceModel: model,
        deviceOs: "Android 13",
        deviceBrowser: "Chrome 120",
      });
    }
  }
  const detail = await stat.statDeviceDetail();
  const top3 = ["TOP0", "TOP1", "TOP2"];
  assert.equal(
    detail.models.slice(0, 3).every((r) => top3.includes(r.label) && r.pv === 2),
    true,
    "TOP10 前三应是各 2 条 PV 的 TOP* 型号"
  );
  assert.equal(detail.models.length, 10, "榜单仍截断 10 行");
  assert.deepEqual(detail.others.models, [{ label: "其他 3 类", pv: 3 }], "13 类 − TOP10 = 3 类");
  // os/browser 只有一个类目 → others 为 null
  assert.deepEqual(detail.others.oses, null);
  assert.deepEqual(detail.others.browsers, null);
});

test("访客深度分析：登录时段/留存/停留退出/点击热力/爬虫/安全往返", async () => {
  await freshDb();
  const pv = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v-default",
    sourceType: "direct",
    source: "",
    ...over,
  });

  // 登录时段：直接注入固定墙钟时间的 login 原始行（recordStat 的 created_at 由 todayStamp
  // 决定、测试无法控时；db.insert 写的行与登录成功路径落库形态一致）
  const loginAt = new Date(Date.now() - 2 * 86_400_000);
  loginAt.setUTCHours(0, 30, 0, 0); // UTC 00:30 = 站点默认 UTC+8 的 08:30
  // created_at 是站点墙钟字符串（UTC+8）：注入的行必须同样转成墙钟口径，否则桶位差 8 小时
  const wallClock = new Date(loginAt.getTime() + 8 * 3600_000);
  await db.insert(
    `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
       source_type, source, device, region, ip_label, visitor_stable, extra, created_at)
     VALUES ('login', 'site', 0, '/login', '', 'lh1', 'direct', '', 'desktop', '', '9.9.9.*', '', '', ?)`,
    [wallClock.toISOString().slice(0, 19).replace("T", " ")]
  );
  const hours = await stat.statLoginHours(7);
  assert.equal(hours.length, 24);
  assert.equal(hours[8].count, 1, "UTC 00:30 → 墙钟 08 时桶");
  assert.equal(
    hours.reduce((s, h) => s + h.count, 0),
    1
  );

  // 留存：stable A 活跃 2 天、stable B 活跃 1 天（不同日由手动 UPDATE 制造不可靠，改用两条记录
  // 同日 + visitor_stable 区分——分桶口径只看「本周活跃天数」，同日多访客各算 1 天）
  await stat.recordStat(pv({ visitorKey: "r1", stableVisitorKey: "stableA" }));
  await stat.recordStat(pv({ visitorKey: "r2", stableVisitorKey: "stableB" }));
  // 空稳定键（v12 前老数据形态）不参与留存聚合
  await stat.recordStat(pv({ visitorKey: "r3", stableVisitorKey: "" }));
  const retention = await stat.statRetention();
  // 同一查询窗口内 stableA/stableB 各出现 1 天 → 全部落「仅 1 天」桶
  assert.equal(retention.total, 2);
  assert.equal(retention.oneDay, 2);
  assert.equal(retention.fewDays, 0);

  // 停留与退出：详情页 2 PV + 1 dwell（深读率 50%），v9 当日只 1 页（跳出样本）
  await stat.recordStat(pv({ targetType: "post", targetId: 1, path: "/p/1", visitorKey: "v9" }));
  await stat.recordStat(pv({ targetType: "post", targetId: 2, path: "/p/2", visitorKey: "v9" }));
  await stat.recordStat({
    kind: "dwell",
    targetType: "post",
    targetId: 1,
    path: "/p/1",
    channelSlug: "",
    visitorKey: "v9",
    sourceType: "direct",
    source: "",
  });
  const eng = await stat.statEngagement();
  assert.equal(eng.detailPv, 2);
  assert.equal(eng.dwellEvents, 1);
  // 跳出口径按 visitor_key 当日全量：r1/r2/r3 各 1 页（单页）+ v9 两页 → 3/4
  assert.equal(eng.bounceRate, 0.75);
  // 退出页口径：每个当日访客恰好贡献一条（末次 PV）；created_at 秒级并列时取哪条不定，
  // 所以只断言总量与首页命中，不断言 v9 的具体末次
  assert.equal(
    eng.exitPages.reduce((s, e) => s + e.exits, 0),
    4,
    "每个当日访客恰好一条退出页"
  );
  assert.ok(
    eng.exitPages.some((e) => e.path === "/"),
    "单页访客的退出页是其唯一页面"
  );

  // 点击热力：3 条 ui_click，g=1×2、g=9×1，坏 extra 忽略
  await stat.recordStat(
    pv({ kind: "ui_click", path: "/p/1", extra: '{"g":1,"el":"a"}', visitorKey: "c1" })
  );
  await stat.recordStat(
    pv({ kind: "ui_click", path: "/p/1", extra: '{"g":1,"el":"b"}', visitorKey: "c1" })
  );
  await stat.recordStat(
    pv({ kind: "ui_click", path: "/", extra: '{"g":9,"el":"u"}', visitorKey: "c2" })
  );
  await stat.recordStat(pv({ kind: "ui_click", path: "/", extra: "not-json", visitorKey: "c2" }));
  const heat = await stat.statClickHeat(7);
  assert.equal(heat.total, 4);
  assert.equal(heat.grid[0], 2);
  assert.equal(heat.grid[8], 1);
  assert.deepEqual(
    heat.pages.map((p) => p.path),
    ["/p/1", "/"]
  );

  // 爬虫与安全
  await stat.recordStat(
    pv({
      kind: "crawler",
      sourceType: "crawler",
      source: "Google",
      visitorKey: "",
      ipLabel: "6.6.6.*",
    })
  );
  await stat.recordStat(
    pv({
      kind: "sec",
      sourceType: "security",
      source: "admin_blocked",
      visitorKey: "",
      ipLabel: "7.7.7.*",
    })
  );
  const crawlers = await stat.statCrawlers(7);
  assert.equal(crawlers.total, 1);
  assert.deepEqual(crawlers.brands, [{ name: "Google", hits: 1 }]);
  const sec = await stat.statSecurity();
  assert.equal(sec.total, 1);
  assert.deepEqual(sec.kinds, [{ name: "admin_blocked", hits: 1 }]);
  assert.deepEqual(sec.ips, [
    { label: "7.7.7.*", ip: "", segment: "7.7.7.*", address: "", hits: 1 },
  ]);
});

test("statCrawlers/statSecurity：source='' 与 'other' 同窗合并为单条 other，name 不重复且 hits 相加", async () => {
  await freshDb();
  const base: StatRecord = {
    kind: "crawler",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "",
    sourceType: "crawler",
    source: "",
  };
  const insert = (kind: "crawler" | "sec", source: string) =>
    stat.recordStat({
      ...base,
      kind,
      sourceType: kind === "crawler" ? "crawler" : "security",
      source,
    });
  await insert("crawler", "");
  await insert("crawler", "");
  await insert("crawler", "other");
  await insert("crawler", "Google");
  const crawlers = await stat.statCrawlers(7);
  assert.equal(crawlers.total, 4);
  assert.deepEqual(crawlers.brands, [
    { name: "other", hits: 3 },
    { name: "Google", hits: 1 },
  ]);
  assert.equal(new Set(crawlers.brands.map((b) => b.name)).size, crawlers.brands.length);

  await insert("sec", "");
  await insert("sec", "other");
  await insert("sec", "admin_blocked");
  const sec = await stat.statSecurity();
  assert.equal(sec.total, 3);
  assert.deepEqual(sec.kinds, [
    { name: "other", hits: 2 },
    { name: "admin_blocked", hits: 1 },
  ]);
  assert.equal(new Set(sec.kinds.map((k) => k.name)).size, sec.kinds.length);
  await freshDb();
});

test("statRegionClicks：今日 click 按大区聚合，排除 pageview 与窗口外事件", async () => {
  await freshDb();
  const event = (over: Partial<StatRecord>): StatRecord => ({
    kind: "click",
    targetType: "post", // 生产转链 click 的 target_type 恒为 post
    targetId: 42,
    path: "/go/42",
    channelSlug: "",
    visitorKey: "v1",
    sourceType: "direct",
    source: "",
    region: "huadong",
    ...over,
  });
  for (let i = 0; i < 3; i++) await stat.recordStat(event({ visitorKey: `e${i}` }));
  // link 诱饵也要计入：本函数按 kind='click' 聚合，不按 target_type 过滤
  for (let i = 0; i < 2; i++) {
    await stat.recordStat(event({ visitorKey: `l${i}`, targetType: "link", region: "huanan" }));
  }
  await stat.recordStat(event({ visitorKey: "e-empty", region: "" }));
  // PV 诱饵：同窗口内再多也不能混入点击口径
  for (let i = 0; i < 5; i++) {
    await stat.recordStat(event({ visitorKey: `pv${i}`, kind: "pageview", region: "xibei" }));
  }

  // 窗口外事件：昨天 23:59:59 与次日 00:00:00 都不应进入「今日」
  const day = stat.todayStamp().slice(0, 10);
  const dayDate = new Date(`${day}T00:00:00.000Z`);
  const prev = new Date(dayDate);
  prev.setUTCDate(prev.getUTCDate() - 1);
  const next = new Date(dayDate);
  next.setUTCDate(next.getUTCDate() + 1);
  const insertOutside = async (d: Date, time: string, visitorKey: string) => {
    await db.insert(
      `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
         source_type, source, device, region, ip_label, visitor_stable, extra, created_at)
       VALUES ('click', 'post', 42, '/go/42', '', ?, 'direct', '', '', 'huabei', '', '', '', ?)`,
      [visitorKey, `${d.toISOString().slice(0, 10)} ${time}`]
    );
  };
  await insertOutside(prev, "23:59:59", "outside-prev");
  await insertOutside(next, "00:00:00", "outside-next");

  assert.deepEqual(await stat.statRegionClicks(), [
    { label: "huadong", clicks: 3 },
    { label: "huanan", clicks: 2 },
    { label: "unknown", clicks: 1 },
  ]);
  // 原地域面板仍只统计 pageview，click 不得混入
  const dims = await stat.statDimensions();
  assert.deepEqual(dims.regions, [{ label: "xibei", pv: 5 }]);
});

test("statRegionClicks：查询异常只 warn 并返回空数组，不让后台 500", async () => {
  await freshDb();
  await db.run("DROP TABLE stat_events");
  assert.deepEqual(await stat.statRegionClicks(), []);
  await freshDb();
});

test("完整 IP 查询契约：onlineIps / sec ips / statClickIps 新数据回显完整 IP，老数据回退脱敏段", async () => {
  await freshDb();
  const base: StatRecord = {
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "base",
    sourceType: "direct",
    source: "",
  };
  // 新事件：完整 IP 由第二参数落 ip_full；PV 走精确 GeoIP，click/sec 保留大区。
  await stat.recordStat(
    { ...base, visitorKey: "pv-new", region: "huadong", ipLabel: "1.2.3.*" },
    "120.24.78.68"
  );
  await stat.recordStat(
    { ...base, visitorKey: "pv-new-2", region: "huadong", ipLabel: "1.2.3.*" },
    "120.24.78.69"
  );
  await stat.recordStat(
    {
      ...base,
      kind: "click",
      visitorKey: "click-new",
      path: "/go/1",
      region: "huadong",
      ipLabel: "5.6.7.*",
    },
    "198.51.100.42"
  );
  await stat.recordStat(
    {
      ...base,
      kind: "click",
      visitorKey: "click-new-2",
      path: "/go/2",
      region: "huadong",
      ipLabel: "5.6.7.*",
    },
    "198.51.100.99"
  );
  // 同一完整 IP 的 click 落在不同 region（老/新口径混用）时仍只出一行，hits 合并。
  await stat.recordStat(
    {
      ...base,
      kind: "click",
      visitorKey: "click-region-2",
      path: "/go/3",
      region: "xinan",
      ipLabel: "5.6.7.*",
    },
    "198.51.100.42"
  );
  await stat.recordStat(
    {
      ...base,
      kind: "sec",
      visitorKey: "sec-new",
      region: "huabei",
      ipLabel: "7.7.7.*",
      sourceType: "security",
      source: "admin_blocked",
    },
    "203.0.113.77"
  );
  // 老事件：ip_full='' 时 label 必须回退到脱敏段，ip 返回空串。
  const now = stat.todayStamp();
  const insertOld = async (kind: string, visitorKey: string, ipLabel: string, region: string) => {
    await db.insert(
      `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
         source_type, source, device, region, ip_label, ip_full, visitor_stable, extra, created_at)
       VALUES (?, 'site', 0, '/', '', ?, 'direct', '', '', ?, ?, '', '', '', ?)`,
      [kind, visitorKey, region, ipLabel, now]
    );
  };
  await insertOld("pageview", "pv-old", "4.4.4.*", "huanan");
  await insertOld("click", "click-old", "8.8.8.*", "xinan");
  await insertOld("sec", "sec-old", "9.9.9.*", "huabei");

  const dims = await stat.statDimensions();
  assert.deepEqual(
    dims.onlineIps.find((row) => row.label === "120.24.78.68"),
    {
      label: "120.24.78.68",
      ip: "120.24.78.68",
      segment: "1.2.3.*",
      address: "广东省|深圳市", // PV 可做省市级 GeoIP
      hits: 1,
      visitors: 1,
    }
  );
  const sibling = dims.onlineIps.find((row) => row.label === "120.24.78.69");
  assert.ok(sibling, "同一脱敏段下的两台主机必须拆成两行");
  assert.equal(sibling!.segment, "1.2.3.*");
  assert.deepEqual(
    dims.onlineIps.find((row) => row.label === "4.4.4.*"),
    {
      label: "4.4.4.*",
      ip: "",
      segment: "4.4.4.*",
      address: "huanan",
      hits: 1,
      visitors: 1,
    }
  );

  const sec = await stat.statSecurity();
  assert.deepEqual(
    sec.ips.find((row) => row.label === "203.0.113.77"),
    {
      label: "203.0.113.77",
      ip: "203.0.113.77",
      segment: "7.7.7.*",
      address: "huabei", // sec 只断言大区字符串
      hits: 1,
    }
  );
  assert.deepEqual(
    sec.ips.find((row) => row.label === "9.9.9.*"),
    {
      label: "9.9.9.*",
      ip: "",
      segment: "9.9.9.*",
      address: "huabei",
      hits: 1,
    }
  );

  const clicks = await stat.statClickIps();
  assert.deepEqual(
    clicks.find((row) => row.label === "198.51.100.42"),
    {
      label: "198.51.100.42",
      ip: "198.51.100.42",
      segment: "5.6.7.*",
      address: "xinan", // 同一 IP 不同 region 不拆行，取 MAX(region) 作代表地址
      hits: 2,
    }
  );
  assert.equal(
    clicks.filter((row) => row.label === "198.51.100.42").length,
    1,
    "同一完整 IP 不得因 region 不同拆成两行"
  );
  assert.ok(
    clicks.some((row) => row.label === "198.51.100.99" && row.segment === "5.6.7.*"),
    "click 同段不同完整 IP 不得合并成一行"
  );
  assert.deepEqual(
    clicks.find((row) => row.label === "8.8.8.*"),
    {
      label: "8.8.8.*",
      ip: "",
      segment: "8.8.8.*",
      address: "xinan",
      hits: 1,
    }
  );
  await freshDb();
});

test("statOverview().todayUvClean：今日真人 UV 只算 is_clean=1 的 pageview 去重 visitor_key，既有口径不变", async () => {
  await freshDb();
  const pv = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v1",
    sourceType: "direct",
    source: "",
    region: "test-region",
    ...over,
  });
  await stat.recordStat(pv({ visitorKey: "v1", isClean: true }));
  await stat.recordStat(pv({ visitorKey: "v1", isClean: true }));
  await stat.recordStat(pv({ visitorKey: "v2", isClean: true }));
  await stat.recordStat(pv({ visitorKey: "v3", isClean: false }));
  await stat.recordStat(pv({ visitorKey: "v4" })); // 缺省 isClean 视为真人写 1
  await stat.recordStat(pv({ kind: "click", visitorKey: "v-click", path: "/go/1", isClean: true }));

  const overview = await stat.statOverview();
  assert.equal(overview.todayPv, 5, "既有今日 PV 口径不变");
  assert.equal(overview.todayUv, 4, "既有今日 UV 口径不变");
  assert.equal(overview.todayUvClean, 3, "今日真人 UV 只算 is_clean=1 的 pageview 去重访客");
  assert.ok(overview.online >= 1, "近 5 分钟在线口径不变");
  const rows = await db.all<{ visitor_key: string; is_clean: number }>(
    "SELECT visitor_key, is_clean FROM stat_events ORDER BY rowid"
  );
  assert.deepEqual(
    rows.map((r) => r.is_clean),
    [1, 1, 1, 0, 1, 1],
    "recordStat 必须按 isClean 写 is_clean，缺省写 1"
  );

  // 查询异常兜底：statOverview 必须补 todayUvClean: 0，不让后台 500
  await db.run("DROP TABLE stat_events");
  const fallback = await stat.statOverview();
  assert.equal(fallback.todayUvClean, 0);
  assert.equal(fallback.todayUv, 0);
  assert.equal(fallback.todayPv, 0);
  await freshDb();
});

test("v46 迁移：新库建库后补齐 is_clean，老库补列可读且历史行默认 0，半列库与 guard 幂等", async () => {
  const migrations = await import("../src/lib/migrations.ts");
  const found = migrations.MIGRATIONS.find((x) => x.version === 46);
  assert.ok(found, "缺少 v46 迁移");
  const m = found!;
  assert.equal(m.name, "stat_events_is_clean");
  assert.deepEqual(m.sql, [
    `ALTER TABLE stat_events ADD COLUMN is_clean INTEGER NOT NULL DEFAULT 0`,
  ]);
  const compat = (d: InstanceType<typeof Database>) =>
    ({ run: (sql: string) => d.exec(sql) }) as unknown;
  const asGuard = (g: unknown) => g as unknown as (d: unknown) => boolean;

  await freshDb();
  const columns = await db.all<{ name: string; notnull: number; dflt_value: string | null }>(
    "PRAGMA table_info(stat_events)"
  );
  const cleanCol = columns.find((c) => c.name === "is_clean");
  assert.ok(cleanCol, "新库建库后必须包含 is_clean（由 v46 迁移补齐）");
  assert.equal(cleanCol!.notnull, 1);
  assert.equal(cleanCol!.dflt_value, "0");

  // v45 老库：有 stat_events 但无 is_clean → guard 触发 → 补列后可读、历史行默认 0、guard 幂等
  const old = new Database(":memory:");
  old.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL DEFAULT '', channel_slug TEXT NOT NULL DEFAULT '',
    visitor_key TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL DEFAULT 'direct',
    source TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '', ip_label TEXT NOT NULL DEFAULT '',
    ip_full TEXT NOT NULL DEFAULT '', visitor_stable TEXT NOT NULL DEFAULT '',
    extra TEXT NOT NULL DEFAULT '', device_model TEXT NOT NULL DEFAULT '',
    device_os TEXT NOT NULL DEFAULT '', device_browser TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL)`);
  assert.equal(asGuard(m.guard)(compat(old)), false, "缺 is_clean 应触发 v46");
  old.exec(
    `INSERT INTO stat_events (kind, target_type, created_at)
     VALUES ('pageview', 'site', '2026-12-24 08:00:00')`
  );
  for (const sql of m.sql) old.exec(sql);
  assert.equal(asGuard(m.guard)(compat(old)), true, "补列后应跳过 v46");
  const historical = old
    .prepare("SELECT is_clean FROM stat_events ORDER BY id DESC LIMIT 1")
    .get() as { is_clean: number };
  assert.equal(historical.is_clean, 0, "v46 前历史行无 clean 判定，默认 0");
  old.exec(
    `INSERT INTO stat_events (kind, target_type, is_clean, created_at)
     VALUES ('pageview', 'site', 1, '2026-12-24 08:01:00')`
  );
  const stored = old.prepare("SELECT is_clean FROM stat_events WHERE is_clean = 1").get() as {
    is_clean: number;
  };
  assert.equal(stored.is_clean, 1, "补列后新增真人行可写 is_clean=1");
  old.close();

  // 半列库（手工已加 is_clean）：guard 跳过 ALTER，不会 duplicate column 崩溃
  const half = new Database(":memory:");
  half.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    is_clean INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
  assert.equal(asGuard(m.guard)(compat(half)), true, "已有 is_clean 的半列库应跳过 v46");
  assert.doesNotThrow(() => {
    if (!asGuard(m.guard)(compat(half))) for (const sql of m.sql) half.exec(sql);
  });
  half.close();
});

test("v47 回填迁移：v46 存量行回填为 1，重复执行幂等", async () => {
  const migrations = await import("../src/lib/migrations.ts");
  const m = migrations.MIGRATIONS.find((x) => x.version === 47);
  assert.ok(m, "缺少 v47 迁移");
  assert.equal(m!.name, "stat_events_is_clean_backfill");
  assert.deepEqual(m!.sql, [`UPDATE stat_events SET is_clean = 1 WHERE is_clean = 0`]);
  assert.equal(m!.guard, undefined, "v47 为幂等 UPDATE，无需 guard");

  const old = new Database(":memory:");
  old.exec(`CREATE TABLE stat_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, target_type TEXT NOT NULL,
    is_clean INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
  old.exec(
    `INSERT INTO stat_events (kind, target_type, is_clean, created_at) VALUES
     ('pageview', 'site', 0, '2026-12-24 07:00:00'),
     ('pageview', 'site', 1, '2026-12-24 07:55:00'),
     ('pageview', 'site', 0, '2026-12-24 07:56:00')`
  );
  for (const sql of m!.sql) old.exec(sql);
  assert.deepEqual(
    old.prepare("SELECT is_clean FROM stat_events ORDER BY id").all(),
    [{ is_clean: 1 }, { is_clean: 1 }, { is_clean: 1 }],
    "v46 存量行应回填为 1"
  );
  for (const sql of m!.sql) old.exec(sql);
  assert.equal(
    (old.prepare("SELECT COUNT(*) AS c FROM stat_events WHERE is_clean = 1").get() as { c: number })
      .c,
    3,
    "重复回填幂等"
  );
  old.close();
});

test("statClickHeat：超过 20000 行时 total/grid 不截断，与 pages 全量口径一致，损坏 extra 不计入 grid", async () => {
  await freshDb();
  const { stampMinutesAgo } = await import("../src/lib/format.ts");
  // 夹具与被测函数分别取 stampMinutesAgo 时，跨秒/跨分钟边界会让 7 天整点恰好落到窗口外，
  // 造成 0 !== 20257 的间歇假红（第 147/148/149 章）；留 60 分钟安全余量，断言不变。
  const since = stampMinutesAgo(7 * 24 * 60 - 60);
  const baseRows = 20250; // 9 × 2250，超过旧实现的 LIMIT 20000
  const perBucket = baseRows / 9;

  await db.run(
    `WITH RECURSIVE seq(n) AS (
       SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?
     )
     INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
       source_type, source, extra, created_at)
     SELECT 'ui_click', 'site', 0,
            CASE WHEN n % 3 = 0 THEN '/a' ELSE '/b' END, '', 'heat' || n,
            'direct', '',
            '{"g":' || (((n - 1) % 9) + 1) || ',"el":"a"}', ?
       FROM seq`,
    [baseRows, since]
  );

  // 边界行：非法/损坏/空 extra 全部计入 total 与 pages，但不计入 grid
  const boundary: Array<[string, string]> = [
    ["not-json", "/a"],
    ['{"g":1.5}', "/a"],
    ['{"g":"3"}', "/a"],
    ['{"g":0}', "/a"],
    ['{"g":10}', "/a"],
    ["{}", "/a"],
    ["", "/a"],
  ];
  for (const [extra, pathValue] of boundary) {
    await db.run(
      `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
         source_type, source, extra, created_at)
       VALUES ('ui_click', 'site', 0, ?, '', 'boundary', 'direct', '', ?, ?)`,
      [pathValue, extra, since]
    );
  }
  // 窗口外与错误 kind 不应进入任何口径
  const oldStamp = stampMinutesAgo(8 * 24 * 60);
  await db.run(
    `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
       source_type, source, extra, created_at)
     VALUES ('ui_click', 'site', 0, '/a', '', 'out', 'direct', '', '{"g":1}', ?)`,
    [oldStamp]
  );
  await db.run(
    `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
       source_type, source, extra, created_at)
     VALUES ('click', 'site', 0, '/a', '', 'wrong', 'direct', '', '{"g":1}', ?)`,
    [since]
  );

  const heat = await stat.statClickHeat(7);
  const expectedTotal = baseRows + boundary.length;
  assert.equal(heat.total, expectedTotal, "total 为近 7 天全量 ui_click，不受 LIMIT 20000 截断");
  assert.deepEqual(
    heat.grid,
    Array<number>(9).fill(perBucket),
    "九宫格每桶恰 2250，损坏/非法 g 不计入"
  );
  assert.equal(
    heat.pages.reduce((sum, p) => sum + p.clicks, 0),
    heat.total,
    "pages 合计与 total 口径一致"
  );
  assert.equal(heat.pages.find((p) => p.path === "/a")?.clicks, 6750 + boundary.length);
  assert.equal(heat.pages.find((p) => p.path === "/b")?.clicks, 13500);
});

test("statOverview().channels：只统计 pageview/click，带 channelSlug 的 ui_click 不得混入频道榜", async () => {
  await freshDb();
  const rec = (over: Partial<StatRecord>): StatRecord => ({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "v1",
    sourceType: "direct",
    source: "",
    region: "test-region",
    ...over,
  });
  await stat.recordStat(
    rec({ kind: "click", channelSlug: "deals", path: "/go/1", visitorKey: "v-click" })
  );
  // 复现 material-click.ts 写入：后台推广位点击以 ui_click 落库且带非空 channelSlug。
  // channels 若漏掉 kind IN ('pageview','click')，该 slug 会以 clicks=0/pv=0 的幽灵行污染频道榜。
  await stat.recordStat(
    rec({
      kind: "ui_click",
      targetType: "link",
      channelSlug: "tb-material",
      path: "/link",
      visitorKey: "v-ui",
      extra: '{"feature":"tb-material"}',
    })
  );

  const overview = await stat.statOverview();
  assert.deepEqual(overview.channels, [{ channel_slug: "deals", clicks: 1, pv: 0 }]);
  assert.ok(
    !overview.channels.some((row) => row.channel_slug === "tb-material"),
    "ui_click 带 channelSlug 不得进入频道榜"
  );
});

// 今日真人 UV 统计降噪（2026-12-29）：env 恢复统一走 try/finally
type UvCleanEnvKey =
  | "PV_HUMAN_UV_MODE"
  | "PV_HUMAN_MAX_DAILY_PAGES"
  | "PV_HUMAN_POOL_CRAWLER_MIN"
  | "PV_HUMAN_POOL_UV_MIN";

async function withUvCleanEnv(
  env: Partial<Record<UvCleanEnvKey, string | undefined>>,
  fn: () => Promise<void> | void
): Promise<void> {
  const saved: Record<UvCleanEnvKey, string | undefined> = {
    PV_HUMAN_UV_MODE: process.env.PV_HUMAN_UV_MODE,
    PV_HUMAN_MAX_DAILY_PAGES: process.env.PV_HUMAN_MAX_DAILY_PAGES,
    PV_HUMAN_POOL_CRAWLER_MIN: process.env.PV_HUMAN_POOL_CRAWLER_MIN,
    PV_HUMAN_POOL_UV_MIN: process.env.PV_HUMAN_POOL_UV_MIN,
  };
  try {
    for (const [key, value] of Object.entries(env) as Array<[UvCleanEnvKey, string | undefined]>) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fn();
  } finally {
    for (const [key, value] of Object.entries(saved) as Array<
      [UvCleanEnvKey, string | undefined]
    >) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function uvCleanInsert(
  kind: string,
  visitorKey: string,
  opts: {
    ipLabel?: string;
    device?: string;
    deviceBrowser?: string;
    deviceModel?: string;
    isClean?: number;
    createdAt?: string;
  } = {}
): Promise<void> {
  return db.run(
    `INSERT INTO stat_events
       (kind, target_type, visitor_key, device, device_browser, device_model, ip_label, is_clean, created_at)
     VALUES (?, 'site', ?, ?, ?, ?, ?, ?, ?)`,
    [
      kind,
      visitorKey,
      opts.device ?? "",
      opts.deviceBrowser ?? "",
      opts.deviceModel ?? "",
      opts.ipLabel ?? "",
      opts.isClean ?? 1,
      opts.createdAt ?? stat.todayStamp(),
    ]
  );
}

test("humanUvCleanConfig：默认 / 合法覆盖 / 非法值与下界回退", async () => {
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: undefined,
      PV_HUMAN_MAX_DAILY_PAGES: undefined,
      PV_HUMAN_POOL_CRAWLER_MIN: undefined,
      PV_HUMAN_POOL_UV_MIN: undefined,
    },
    () => {
      assert.deepEqual(stat.humanUvCleanConfig(), {
        mode: "enforce",
        maxDailyPages: 50,
        poolCrawlerMin: 20,
        poolUvMin: 5,
      });
    }
  );
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: " observe ",
      PV_HUMAN_MAX_DAILY_PAGES: "49",
      PV_HUMAN_POOL_CRAWLER_MIN: "21",
      PV_HUMAN_POOL_UV_MIN: "6",
    },
    () => {
      assert.deepEqual(stat.humanUvCleanConfig(), {
        mode: "observe",
        maxDailyPages: 49,
        poolCrawlerMin: 21,
        poolUvMin: 6,
      });
    }
  );
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: "unknown",
      PV_HUMAN_MAX_DAILY_PAGES: "1",
      PV_HUMAN_POOL_CRAWLER_MIN: "0",
      PV_HUMAN_POOL_UV_MIN: "abc",
    },
    () => {
      assert.deepEqual(stat.humanUvCleanConfig(), {
        mode: "enforce",
        maxDailyPages: 50,
        poolCrawlerMin: 20,
        poolUvMin: 5,
      });
    }
  );
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: "off",
      PV_HUMAN_MAX_DAILY_PAGES: "2",
      PV_HUMAN_POOL_CRAWLER_MIN: "1",
      PV_HUMAN_POOL_UV_MIN: "1",
    },
    () => {
      assert.deepEqual(stat.humanUvCleanConfig(), {
        mode: "off",
        maxDailyPages: 2,
        poolCrawlerMin: 1,
        poolUvMin: 1,
      });
    }
  );
});

test("statOverview().todayUvClean（enforce）：day-level sticky、单日高频、空 UA 特征逐条排除，普通夹具保留", async () => {
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: "enforce",
      PV_HUMAN_MAX_DAILY_PAGES: undefined,
      PV_HUMAN_POOL_CRAWLER_MIN: undefined,
      PV_HUMAN_POOL_UV_MIN: undefined,
    },
    async () => {
      await freshDb();
      // 同一 key 混有 is_clean=1/0：day-level sticky 排除（旧口径会误计入）
      await uvCleanInsert("pageview", "mix", { isClean: 1, device: "desktop" });
      await uvCleanInsert("pageview", "mix", { isClean: 0, device: "desktop" });
      // 单日高频：50 排除，49 保留
      for (let i = 0; i < 50; i++) await uvCleanInsert("pageview", "pv50", { device: "desktop" });
      for (let i = 0; i < 49; i++) await uvCleanInsert("pageview", "pv49", { device: "desktop" });
      // 全部事件都是空 UA 特征：排除；混合 UA：保留
      await uvCleanInsert("pageview", "blank", {
        device: "other",
        deviceBrowser: "",
        deviceModel: "",
      });
      await uvCleanInsert("pageview", "blank", {
        device: "other",
        deviceBrowser: "",
        deviceModel: "",
      });
      await uvCleanInsert("pageview", "mixed-ua", {
        device: "other",
        deviceBrowser: "",
        deviceModel: "",
      });
      await uvCleanInsert("pageview", "mixed-ua", { device: "desktop" });
      // 既有普通夹具：device='' 与 device='desktop' 均不被空 UA 规则误排
      await uvCleanInsert("pageview", "empty-device", { device: "" });
      await uvCleanInsert("pageview", "desktop", { device: "desktop" });

      const enforce = await stat.statOverview();
      assert.equal(enforce.todayPv, 107, "今日 PV 口径不变");
      assert.equal(enforce.todayUv, 7, "今日 UV 口径不变");
      assert.equal(enforce.todayUvClean, 4, "只保留 pv49 / mixed-ua / empty-device / desktop");

      // off / observe 回退旧 SQL 语义：任一 is_clean=1 即计入
      for (const mode of ["off", "observe"] as const) {
        await withUvCleanEnv({ PV_HUMAN_UV_MODE: mode }, async () => {
          const legacy = await stat.statOverview();
          assert.equal(legacy.todayPv, 107);
          assert.equal(legacy.todayUv, 7);
          assert.equal(legacy.todayUvClean, 7, `${mode} 必须保持旧 is_clean 任一命中语义`);
        });
      }
      await freshDb();
    }
  );
});

test("statOverview().todayUvClean（enforce）：高置信同源爬虫池零点击排除，同段有 click 或不足阈值不排除", async () => {
  await withUvCleanEnv(
    {
      PV_HUMAN_UV_MODE: "enforce",
      PV_HUMAN_MAX_DAILY_PAGES: undefined,
      PV_HUMAN_POOL_CRAWLER_MIN: undefined,
      PV_HUMAN_POOL_UV_MIN: undefined,
    },
    async () => {
      await freshDb();
      const pool = async (label: string, crawlerCount: number, prefix: string, uvCount: number) => {
        for (let i = 0; i < crawlerCount; i++) {
          await uvCleanInsert("crawler", "", { ipLabel: label, device: "other", isClean: 0 });
        }
        for (let i = 0; i < uvCount; i++) {
          await uvCleanInsert("pageview", `${prefix}${i}`, {
            ipLabel: label,
            device: "desktop",
          });
        }
      };
      // 满足 crawler>=20、pv_uv>=5、click=0 → 整段 5 个 key 排除
      await pool("87.81.1.*", 20, "bot", 5);
      // 同段有 1 次 click → 视为共享 NAT/CGNAT，保留
      await pool("104.29.1.*", 20, "nat", 5);
      await uvCleanInsert("click", "nat-clicker", { ipLabel: "104.29.1.*" });
      // crawler 仅 19 次（低于阈值）→ 保留
      await pool("87.81.2.*", 19, "low-crawl", 5);
      // pv UV 仅 4（低于阈值）→ 保留
      await pool("87.81.3.*", 20, "low-uv", 4);
      // 普通无 ip_label 访客 → 保留
      await uvCleanInsert("pageview", "plain", { device: "desktop" });

      const enforce = await stat.statOverview();
      assert.equal(enforce.todayPv, 20, "今日 PV 口径不变");
      assert.equal(enforce.todayUv, 20, "今日 UV 口径不变");
      assert.equal(
        enforce.todayUvClean,
        15,
        "仅排除零点击同源爬虫池的 5 个 key，有 click 或不足阈值的段保留"
      );

      // 调高 crawler 阈值后，原池也应保留
      await withUvCleanEnv({ PV_HUMAN_POOL_CRAWLER_MIN: "21" }, async () => {
        const raised = await stat.statOverview();
        assert.equal(raised.todayUvClean, 20, "crawler 阈值提高到 21 后不再排除任何池");
      });
      await freshDb();
    }
  );
});

test("点击时段分布：kind='click' 按 24 小时补零聚合，与登录时段同口径", async () => {
  await freshDb();
  // 与登录时段用例同款：recordStat 的 created_at 由 todayStamp 决定、测试无法控时，
  // 直接注入固定墙钟时间的 click 原始行（与 trackClick 落库形态一致）
  const insertClick = (wallClockIso: string) =>
    db.insert(
      `INSERT INTO stat_events (kind, target_type, target_id, path, channel_slug, visitor_key,
         source_type, source, device, region, ip_label, visitor_stable, extra, created_at)
       VALUES ('click', 'post', 1, '/p/1', '', 'ch1', 'direct', '', 'desktop', '', '9.9.9.*', '', '', ?)`,
      [wallClockIso]
    );
  const clickAt = new Date(Date.now() - 86_400_000);
  clickAt.setUTCHours(16, 15, 0, 0); // UTC 16:15 = 站点默认 UTC+8 的次日 00:15 → 00 时桶
  insertClick(
    new Date(clickAt.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ")
  );
  const clickAt2 = new Date(Date.now() - 2 * 86_400_000);
  clickAt2.setUTCHours(2, 0, 0, 0); // UTC 02:00 = 墙钟 10:00 → 10 时桶
  insertClick(
    new Date(clickAt2.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ")
  );

  const hours = await stat.statClickHours(7);
  assert.equal(hours.length, 24, "补零到 24 桶");
  assert.equal(hours[0].count, 1, "UTC 16:15 → 墙钟 00 时桶");
  assert.equal(hours[10].count, 1, "UTC 02:00 → 墙钟 10 时桶");
  assert.equal(
    hours.reduce((s, h) => s + h.count, 0),
    2
  );
  // 与登录时段互不混桶：本库无 login 行，登录时段应全零
  const logins = await stat.statLoginHours(7);
  assert.equal(
    logins.reduce((s, h) => s + h.count, 0),
    0,
    "click 不应计入登录时段"
  );
  await freshDb();
});
