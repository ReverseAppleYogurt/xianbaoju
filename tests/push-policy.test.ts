/**
 * 免打扰时段 + 同类消息合并的回归测试。
 *
 * 单测覆盖纯函数边界（时间解析、跨零点、合并窗口、相似标题），
 * DB 集成用 openDatabase(":memory:") + runMigrations 验证 v48 老库升级与查询权限边界，
 * 源码契约断言锁住 dispatchPost / sendWebpush / 设置页 / SW / /push 文案的最终接线。
 * 仅用 node 内建模块与本地 src，不联网、不写真实库、不改 package.json 信任根。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

type Database = import("sql.js").Database;
type SqlJsCompat = import("../src/lib/sqlite-driver.ts").SqlJsCompat;

const policy = await import("../src/lib/push-policy.ts");
const format = await import("../src/lib/format.ts");
const { runMigrations } = await import("../src/lib/migrations.ts");
const { SCHEMA_SQL } = await import("../src/lib/schema.ts");
const { openDatabase } = await import("../src/lib/sqlite-driver.ts");
const queries = await import("../src/lib/queries.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const pushSrc = read("src/lib/push.ts");

/** 提取顶层函数源码，用于可证伪的源码契约断言 */
function functionSource(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `缺少 ${signature}`);
  const end = src.indexOf("\n}", start + signature.length);
  assert.ok(end > start, `未找到 ${signature} 的函数结束`);
  return src.slice(start, end + 2);
}

/** 模拟已到 v47 的线上老库：表结构是 v47 口径，schema_migrations 记到 47 */
function openLegacyV47(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  db.run(
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`
  );
  for (let version = 1; version <= 47; version++) {
    db.run(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`, [
      version,
      "legacy",
      "2026-12-31 00:00:00",
    ]);
  }
  return db;
}

function tableColumns(db: SqlJsCompat, table: string): Array<Record<string, unknown>> {
  const res = db.exec(`PRAGMA table_info(${table})`)[0];
  if (!res) return [];
  const at = (name: string) => res.columns.indexOf(name);
  return res.values.map((row) => ({
    name: String(row[at("name")]),
    type: String(row[at("type")]),
    notnull: Number(row[at("notnull")]),
    dflt_value: row[at("dflt_value")],
  }));
}

/** 把内存库挂成 db.ts 的 Store，让 queries.ts 直接跑在迁移后的库上；返回还原函数 */
function useMemoryStore(db: SqlJsCompat): () => void {
  // :memory: 没有 WAL 文件，屏蔽 persist() 的 checkpoint 定时器
  db.checkpoint = () => {};
  const g = globalThis as unknown as { __zhxb?: Promise<unknown> };
  const previous = g.__zhxb;
  const store = { db, compat: db, timer: null as ReturnType<typeof setTimeout> | null };
  g.__zhxb = Promise.resolve(store);
  return () => {
    if (store.timer) clearTimeout(store.timer);
    if (previous === undefined) delete g.__zhxb;
    else g.__zhxb = previous;
    db.close();
  };
}

function seedSubscription(db: SqlJsCompat, endpoint: string, userId: number): void {
  db.run(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, 'p256dh', 'auth', '2026-12-31 00:00:00')`,
    [userId, endpoint]
  );
}

test("parseTimeOfDay：严格 HH:MM 00:00..23:59，非法一律返回 null", () => {
  assert.equal(policy.parseTimeOfDay("00:00"), 0);
  assert.equal(policy.parseTimeOfDay("23:59"), 1439);
  assert.equal(policy.parseTimeOfDay(" 09:05 "), 545);
  assert.equal(policy.parseTimeOfDay("12:30"), 750);

  for (const bad of [
    "24:00",
    "9:5",
    "/",
    "",
    "12:60",
    "-1:00",
    "12:5a",
    null,
    undefined,
    0,
    123,
    {},
  ]) {
    assert.equal(policy.parseTimeOfDay(bad), null, `非法时间 ${String(bad)} 必须返回 null`);
  }
});

test("parseQuietWindow：跨零点合法、起止相同与任一端非法均返回 null", () => {
  assert.deepEqual(policy.parseQuietWindow("23:00", "07:00"), { startMin: 1380, endMin: 420 });
  assert.deepEqual(policy.parseQuietWindow("01:00", "07:00"), { startMin: 60, endMin: 420 });
  assert.equal(policy.parseQuietWindow("08:00", "08:00"), null, "起止相同视为未配置");
  assert.equal(policy.parseQuietWindow(" 08:00 ", "08:00"), null);
  for (const [start, end] of [
    ["24:00", "07:00"],
    ["23:00", "9:5"],
    ["/", "07:00"],
    ["23:00", null],
    [null, null],
    [0, 420],
  ]) {
    assert.equal(
      policy.parseQuietWindow(start, end),
      null,
      `非法窗口 ${String(start)}-${String(end)} 必须返回 null`
    );
  }
});

test("isQuietHours：白天窗口起含尾不含、跨零点边界与空串永不免打扰", () => {
  // 09:00-18:00：540 含、1080 不含
  assert.equal(policy.isQuietHours(540, "09:00", "18:00"), true);
  assert.equal(policy.isQuietHours(1079, "09:00", "18:00"), true);
  assert.equal(policy.isQuietHours(1080, "09:00", "18:00"), false);
  assert.equal(policy.isQuietHours(539, "09:00", "18:00"), false);

  // 23:00-07:00：23:00 与 02:00 免打扰，07:00 与 22:59 不免打扰
  assert.equal(policy.isQuietHours(1380, "23:00", "07:00"), true);
  assert.equal(policy.isQuietHours(120, "23:00", "07:00"), true);
  assert.equal(policy.isQuietHours(0, "23:00", "07:00"), true);
  assert.equal(policy.isQuietHours(419, "23:00", "07:00"), true);
  assert.equal(policy.isQuietHours(420, "23:00", "07:00"), false);
  assert.equal(policy.isQuietHours(1379, "23:00", "07:00"), false);

  for (const [start, end] of [
    ["", ""],
    ["23:00", ""],
    ["", "07:00"],
    ["24:00", "07:00"],
    ["08:00", "08:00"],
  ]) {
    for (const minute of [0, 720, 1439]) {
      assert.equal(
        policy.isQuietHours(minute, start, end),
        false,
        `空/非法窗口 ${start}-${end} 不得免打扰`
      );
    }
  }
});

test("normalizeMergeWindow：空值归 0、0..3600 整数秒合法、非法抛「合并窗口不合法」", () => {
  for (const empty of ["", "   ", undefined, null]) {
    assert.equal(policy.normalizeMergeWindow(empty), 0);
  }
  for (const [raw, expected] of [
    [0, 0],
    ["0", 0],
    [600, 600],
    ["600", 600],
    [3600, 3600],
    ["3600", 3600],
  ] as Array<[unknown, number]>) {
    assert.equal(policy.normalizeMergeWindow(raw), expected);
  }
  for (const bad of ["abc", "-1", -1, 3601, "3601", 1.5, "600.5", true, {}, NaN, Infinity]) {
    assert.throws(
      () => policy.normalizeMergeWindow(bad),
      /合并窗口不合法/,
      `非法窗口 ${String(bad)} 必须抛错`
    );
  }
});

test("parseChannelPolicy 解析与回落默认、assertChannelPolicyConfig 写入前校验", () => {
  assert.deepEqual(policy.parseChannelPolicy({}), policy.DEFAULT_PUSH_POLICY);
  assert.deepEqual(
    policy.parseChannelPolicy({ quietStart: "23:00", quietEnd: "07:00", mergeWindowSec: "600" }),
    { quietStart: "23:00", quietEnd: "07:00", mergeWindowSec: 600 }
  );
  // 脏配置回落默认值，不让分发被脏配置阻断
  assert.deepEqual(
    policy.parseChannelPolicy({ quietStart: "24:00", quietEnd: "07:00", mergeWindowSec: "bad" }),
    policy.DEFAULT_PUSH_POLICY
  );
  assert.deepEqual(
    policy.parseChannelPolicy({ quietStart: "23:00", quietEnd: "", mergeWindowSec: -1 }),
    policy.DEFAULT_PUSH_POLICY
  );

  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({}));
  assert.doesNotThrow(() =>
    policy.assertChannelPolicyConfig({ quietStart: "", quietEnd: "", mergeWindowSec: "" })
  );
  assert.doesNotThrow(() =>
    policy.assertChannelPolicyConfig({
      quietStart: "23:00",
      quietEnd: "07:00",
      mergeWindowSec: 600,
    })
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "24:00", quietEnd: "07:00" }),
    /免打扰时段不合法/
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "09:00", quietEnd: "9:5" }),
    /免打扰时段不合法/
  );
  for (const mergeWindowSec of ["abc", -1, 3601]) {
    assert.throws(
      () => policy.assertChannelPolicyConfig({ mergeWindowSec }),
      /合并窗口不合法/,
      `非法 mergeWindowSec=${String(mergeWindowSec)} 必须抛错`
    );
  }
});

test("isSimilarPushTitle / findRecentSimilarPush：相似命中，价格差 >15%、关闭窗口、同 id、异标题均否决", () => {
  const title = "维达抽纸好价";
  assert.equal(policy.isSimilarPushTitle(title, title, 20, 20), true);
  assert.equal(policy.isSimilarPushTitle(title, title, 20, 22), true);
  assert.equal(policy.isSimilarPushTitle(title, title, 20, 25), false, "价格差 20% 必须不命中");
  assert.equal(policy.isSimilarPushTitle(title, "显卡好价", 20, 20), false);

  const recent = [{ id: 7, title, price: 20 }];
  assert.equal(
    policy.findRecentSimilarPush({ id: 8, title, price: 20 }, recent, 600),
    true,
    "窗口内相似标题应命中"
  );
  assert.equal(
    policy.findRecentSimilarPush({ id: 8, title, price: 25 }, recent, 600),
    false,
    "价格差 >15% 不命中"
  );
  assert.equal(policy.findRecentSimilarPush({ id: 8, title, price: 20 }, recent, 0), false);
  assert.equal(policy.findRecentSimilarPush({ id: 8, title, price: 20 }, recent, -1), false);
  assert.equal(
    policy.findRecentSimilarPush({ id: 7, title, price: 20 }, recent, 600),
    false,
    "同 id 必须排除"
  );
  assert.equal(
    policy.findRecentSimilarPush({ id: 8, title: "显卡好价", price: 20 }, recent, 600),
    false
  );
});

test("siteMinutesNow：按 format.ts 的 stamp()/hhmm() 站点时区取分钟", () => {
  const src = functionSource(read("src/lib/push-policy.ts"), "export function siteMinutesNow");
  assert.match(src, /hhmm\(stamp\(now\)\)/);
  assert.match(src, /parseTimeOfDay/);

  const previousOffset = process.env.TZ_OFFSET;
  const previousZone = process.env.SITE_TZ;
  try {
    delete process.env.SITE_TZ;
    process.env.TZ_OFFSET = "+08:00";
    // 2026-12-31T16:30:00Z 在 +08:00 站点时区是 2027-01-01 00:30 -> 30 分钟
    const fixed = new Date("2026-12-31T16:30:00.000Z");
    assert.equal(format.stamp(fixed), "2027-01-01 00:30:00");
    assert.equal(format.hhmm(format.stamp(fixed)), "00:30");
    assert.equal(policy.siteMinutesNow(fixed), 30);

    process.env.TZ_OFFSET = "-05:00";
    // 同一 UTC 时刻在 -05:00 站点时区是 11:30 -> 690 分钟，证明不是按运行机本地时区
    assert.equal(policy.siteMinutesNow(fixed), 690);
  } finally {
    if (previousOffset === undefined) delete process.env.TZ_OFFSET;
    else process.env.TZ_OFFSET = previousOffset;
    if (previousZone === undefined) delete process.env.SITE_TZ;
    else process.env.SITE_TZ = previousZone;
  }
});

test("v47 老库跑 v48 迁移补三列与默认值，重复运行幂等", async () => {
  const db = openLegacyV47();
  try {
    const before = tableColumns(db, "push_subscriptions").map((c) => c.name);
    assert.equal(before.includes("quiet_start"), false, "v47 老库不应有 quiet_start");
    assert.equal(before.includes("quiet_end"), false, "v47 老库不应有 quiet_end");
    assert.equal(before.includes("merge_window_sec"), false, "v47 老库不应有 merge_window_sec");

    const first = await runMigrations(db as unknown as Database);
    assert.deepEqual(first.applied, [48], "v47 老库必须应用 v48 迁移");

    const after = tableColumns(db, "push_subscriptions");
    const byName = new Map(after.map((c) => [c.name, c]));
    assert.equal(byName.get("quiet_start")?.type, "TEXT");
    assert.equal(byName.get("quiet_start")?.notnull, 1);
    assert.equal(byName.get("quiet_start")?.dflt_value, "''");
    assert.equal(byName.get("quiet_end")?.type, "TEXT");
    assert.equal(byName.get("quiet_end")?.notnull, 1);
    assert.equal(byName.get("quiet_end")?.dflt_value, "''");
    assert.equal(byName.get("merge_window_sec")?.type, "INTEGER");
    assert.equal(byName.get("merge_window_sec")?.notnull, 1);
    assert.equal(byName.get("merge_window_sec")?.dflt_value, "0");

    seedSubscription(db, "https://fcm.googleapis.com/fcm/send/legacy", 0);
    const row = db.exec(
      `SELECT quiet_start, quiet_end, merge_window_sec FROM push_subscriptions
       WHERE endpoint = 'https://fcm.googleapis.com/fcm/send/legacy'`
    )[0];
    assert.deepEqual(row.values[0], ["", "", 0], "老订阅默认应为 '' / '' / 0");

    const second = await runMigrations(db as unknown as Database);
    assert.deepEqual(second.applied, [], "二次执行 runMigrations 必须幂等");
  } finally {
    db.close();
  }
});

test("getPushSubscriptions() 返回 v48 三列偏好", async () => {
  const db = openLegacyV47();
  const restore = useMemoryStore(db);
  try {
    await runMigrations(db as unknown as Database);
    seedSubscription(db, "https://fcm.googleapis.com/fcm/send/cols", 3);
    const rows = await queries.getPushSubscriptions();
    assert.equal(rows.length, 1);
    for (const key of ["quiet_start", "quiet_end", "merge_window_sec"]) {
      assert.ok(key in rows[0], `getPushSubscriptions() 必须返回 ${key}`);
    }
    assert.equal(rows[0].quiet_start, "");
    assert.equal(rows[0].quiet_end, "");
    assert.equal(rows[0].merge_window_sec, 0);
  } finally {
    restore();
  }
});

test("updatePushSubscriptionPreferences 对匿名与本人订阅生效，他人 endpoint 不改", async () => {
  const db = openLegacyV47();
  const restore = useMemoryStore(db);
  try {
    await runMigrations(db as unknown as Database);
    const anon = "https://fcm.googleapis.com/fcm/send/anon";
    const own = "https://fcm.googleapis.com/fcm/send/own";
    const other = "https://fcm.googleapis.com/fcm/send/other";
    seedSubscription(db, anon, 0);
    seedSubscription(db, own, 7);
    seedSubscription(db, other, 8);

    const pref = { quietStart: "23:00", quietEnd: "07:00", mergeWindowSec: 600 };
    assert.equal(
      await queries.updatePushSubscriptionPreferences({ endpoint: anon, userId: 7, ...pref }),
      true
    );
    assert.equal(
      await queries.updatePushSubscriptionPreferences({ endpoint: own, userId: 7, ...pref }),
      true
    );
    assert.equal(
      await queries.updatePushSubscriptionPreferences({ endpoint: other, userId: 7, ...pref }),
      false
    );
    assert.equal(
      await queries.updatePushSubscriptionPreferences({
        endpoint: "https://fcm.googleapis.com/fcm/send/missing",
        userId: 7,
        ...pref,
      }),
      false
    );

    const byEndpoint = new Map((await queries.getPushSubscriptions()).map((s) => [s.endpoint, s]));
    for (const ep of [anon, own]) {
      assert.equal(byEndpoint.get(ep)?.quiet_start, "23:00");
      assert.equal(byEndpoint.get(ep)?.quiet_end, "07:00");
      assert.equal(byEndpoint.get(ep)?.merge_window_sec, 600);
    }
    assert.equal(byEndpoint.get(other)?.quiet_start, "", "他人 endpoint 不得被改");
    assert.equal(byEndpoint.get(other)?.quiet_end, "");
    assert.equal(byEndpoint.get(other)?.merge_window_sec, 0);
  } finally {
    restore();
  }
});

test("getRecentPushedPosts 只返回 status='ok'、post_id>0、created_at >= since 的 JOIN 结果", async () => {
  const db = openLegacyV47();
  const restore = useMemoryStore(db);
  try {
    await runMigrations(db as unknown as Database);
    for (const [id, title, price] of [
      [101, "维达抽纸好价", 20],
      [102, "错误推送帖", 30],
      [103, "过期推送帖", 40],
      [104, "别的通道帖", 50],
      [105, "边界推送帖", 60],
    ] as Array<[number, string, number]>) {
      db.run(
        `INSERT INTO posts (id, channel_id, title, price, published_at, created_at)
         VALUES (?, 1, ?, ?, '2026-12-31 09:00:00', '2026-12-31 09:00:00')`,
        [id, title, price]
      );
    }
    for (const [channelId, postId, status, createdAt] of [
      [1, 101, "ok", "2026-12-31 10:00:00"],
      [1, 102, "error", "2026-12-31 10:01:00"],
      [1, 0, "ok", "2026-12-31 10:02:00"],
      [1, 103, "ok", "2026-12-31 08:00:00"],
      [2, 104, "ok", "2026-12-31 10:03:00"],
      [1, 105, "ok", "2026-12-31 10:04:00"],
    ] as Array<[number, number, string, string]>) {
      db.run(
        `INSERT INTO push_logs (channel_id, post_id, type, status, created_at)
         VALUES (?, ?, 'bark', ?, ?)`,
        [channelId, postId, status, createdAt]
      );
    }

    const rows = await queries.getRecentPushedPosts(1, "2026-12-31 09:00:00");
    assert.deepEqual(
      rows.map((r) => r.id),
      [105, 101],
      "只应返回本通道 status=ok、post_id>0、时间 >= since 的推送"
    );
    assert.equal(rows[0].title, "边界推送帖");
    assert.equal(rows[0].price, 60);
    assert.equal(rows[0].created_at, "2026-12-31 10:04:00");
    assert.equal(rows[1].title, "维达抽纸好价");
    assert.equal(rows[1].price, 20);

    // since 边界是 >=：恰在 since 的记录必须保留
    const boundary = await queries.getRecentPushedPosts(1, "2026-12-31 10:04:00");
    assert.deepEqual(
      boundary.map((r) => r.id),
      [105]
    );
  } finally {
    restore();
  }
});

test("dispatchPost 源码契约：过滤后执行免打扰与通道合并，再发送且保留既有锚点", () => {
  const dispatch = functionSource(pushSrc, "export async function dispatchPost");
  const matchStmt = "if (!matchesPushChannel(channel, post)) continue;";
  const quietStmt = "isQuietHours(siteMinutesNow()";
  const similarStmt = "findRecentSimilarPush(";
  const sendStmt = "await sendToChannel(channel, payload, post);";
  for (const anchor of [matchStmt, quietStmt, similarStmt, sendStmt]) {
    assert.ok(dispatch.includes(anchor), `dispatchPost 缺少 ${anchor}`);
  }
  assert.ok(
    dispatch.indexOf(matchStmt) < dispatch.indexOf(sendStmt),
    "matchesPushChannel 必须先于 sendToChannel"
  );
  assert.ok(
    dispatch.indexOf(matchStmt) < dispatch.indexOf(quietStmt) &&
      dispatch.indexOf(quietStmt) < dispatch.indexOf(similarStmt) &&
      dispatch.indexOf(similarStmt) < dispatch.indexOf(sendStmt),
    "分发顺序必须是通道过滤 -> 免打扰 -> 同类合并 -> 发送"
  );
  assert.match(dispatch, /getRecentPushedPosts\(/);
});

test("sendWebpush 源码契约：用户级免打扰与 __zhxbPushMergeCache 且保留既有锚点", () => {
  const sendWebpush = functionSource(pushSrc, "async function sendWebpush");
  const anchors = [
    "isAllowedPushSubscriptionEndpoint(sub.endpoint)",
    "isValidPushSubscriptionKeyMaterial(sub.p256dh, sub.auth)",
    "timeout: 10_000",
    "let authFailed = 0",
    "if (status === 401 || status === 403) authFailed++",
    "if (authFailed > 0)",
    "shouldNotify(",
    "isQuietHours(siteMinutesNow(), sub.quiet_start, sub.quiet_end)",
    "normalizeMergeWindow(sub.merge_window_sec)",
    "findRecentSimilarPush(",
    "prunePushMergeCache()",
    "mergeCache.get(sub.endpoint)",
    "mergeCache.set(sub.endpoint,",
  ];
  for (const anchor of anchors) {
    assert.ok(sendWebpush.includes(anchor), `sendWebpush 缺少 ${anchor}`);
  }
  assert.match(pushSrc, /__zhxbPushMergeCache\?: Map<string, PushMergeRecord>/);
  assert.match(pushSrc, /\)\.__zhxbPushMergeCache \?\?= new Map\(\)/);
});

test("设置页 action、偏好组件与 SW 源码契约", () => {
  const actions = read("src/app/(site)/settings/notify/actions.ts");
  assert.match(actions, /export async function savePushPreferencesAction/);
  assert.match(actions, /updatePushSubscriptionPreferences\(/);
  assert.match(actions, /parseQuietWindow\(/);
  assert.match(actions, /normalizeMergeWindow\(/);

  const comp = read("src/components/push-preferences.tsx");
  assert.match(comp, /"use client"/);
  assert.match(comp, /pushManager\.getSubscription\(\)/);
  const effectAt = comp.indexOf("useEffect(");
  assert.ok(effectAt > 0, "浏览器订阅查询应放在 useEffect 内");
  assert.equal(comp.slice(0, effectAt).includes("window"), false, "SSR 阶段不得读 window");

  const sw = read("public/sw.js");
  assert.match(sw, /function safePushUrl\(/);
  assert.match(
    sw,
    /const url = safePushUrl\(event\.notification\.data && event\.notification\.data\.url\);/
  );
  assert.match(
    sw,
    /\.showNotification\(title, options\)\s*\.catch\(\(err\) => console\.warn\("showNotification failed", err\)\)/
  );
  assert.match(sw, /event\.waitUntil\(\s*self\.registration\s*\.showNotification\(/);
});

test("/push 页面移除「未提供」口径并保留 6 卡片顺序与既有锁定文案", () => {
  const page = read("src/app/(site)/push/page.tsx");
  const compact = page.replace(/\s+/g, "");
  assert.doesNotMatch(page, /目前没有免打扰时段与同类消息合并/);
  assert.doesNotMatch(page, /免打扰时段与同类消息合并仍未提供/);
  assert.doesNotMatch(page, /通道级的关键词过滤、免打扰与消息合并仍未提供/);
  assert.match(page, /确认邮件/);
  assert.ok(compact.includes("不足8条用最新线报补齐"), "保留每日精选邮件补齐口径");
  assert.match(page, /站长在后台启用 Web Push/);
  assert.ok(compact.includes("quietStart"), "页面应说明 quietStart 免打扰配置");

  const ids = [...page.matchAll(/^\s*id: "([a-z]+)",$/gm)].map((m) => m[1]);
  assert.deepEqual(ids, ["webpush", "bark", "ntfy", "dingtalk", "feishu", "wecom"]);
});

test("assertChannelPolicyConfig 严格化：单边免打扰/起止相同必须抛，合法窗口与合并窗口通过", () => {
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "23:00" }),
    /免打扰开始和结束必须同时填写/
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietEnd: "07:00" }),
    /免打扰开始和结束必须同时填写/
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "23:00", quietEnd: "" }),
    /免打扰开始和结束必须同时填写/
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "23:00", quietEnd: "23:00" }),
    /免打扰时段不合法/
  );
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "23:00", quietEnd: " 23:00 " }),
    /免打扰时段不合法/
  );

  assert.doesNotThrow(() =>
    policy.assertChannelPolicyConfig({ quietStart: "23:00", quietEnd: "07:00" })
  );
  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({ mergeWindowSec: 0 }));
  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({ mergeWindowSec: "0" }));
  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({ mergeWindowSec: 3600 }));
  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({ mergeWindowSec: "600" }));
  assert.doesNotThrow(() => policy.assertChannelPolicyConfig({ mergeWindowSec: "" }));
  // 空白视为未填写：与另一端非空组合时按单边处理
  assert.throws(
    () => policy.assertChannelPolicyConfig({ quietStart: "  ", quietEnd: "07:00" }),
    /免打扰开始和结束必须同时填写/
  );
});

test("savePushPreferencesAction 源码契约：区分 pref-owner / pref-missing，检查更新结果且不再失效规则缓存", () => {
  const actions = read("src/app/(site)/settings/notify/actions.ts");
  const saveAction = functionSource(actions, "export async function savePushPreferencesAction");
  assert.match(saveAction, /if \(!updated\)/, "必须检查 updatePushSubscriptionPreferences 返回值");
  assert.match(saveAction, /pref-missing/);
  assert.match(saveAction, /pref-owner/);
  assert.match(saveAction, /updatePushSubscriptionPreferences\(/);
  assert.match(saveAction, /parseQuietWindow\(/);
  assert.match(saveAction, /normalizeMergeWindow\(/);
  assert.match(saveAction, /push-pref:\$\{user\?\.id \?\? endpoint\}/);
  assert.equal(
    saveAction.includes("invalidatePushRulesCache"),
    false,
    "保存订阅偏好与本 action 无关的规则缓存无关，必须移除该调用"
  );
});
