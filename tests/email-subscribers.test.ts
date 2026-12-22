/**
 * 邮件订阅回归：邮箱清洗 / 订阅幂等 / 退订 / digest 选品与模板。
 * 隔离方式与 stat.test.ts 一致：独立临时库 + closeStore() 后删库，不联网、不发信。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import Database from "better-sqlite3";

// 纯 .mjs 核心：与生产脚本 deploy/digest/send-digest.mjs 用的是同一份实现
import * as core from "../deploy/digest/digest-core.mjs";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type SubsModule = typeof import("../src/lib/email-subscribers.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-subs-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let subs: SubsModule;

const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ["DB_PATH", "SEED_DEMO", "SITE_URL", "TZ_OFFSET"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  delete process.env.SITE_URL;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  subs = await import("../src/lib/email-subscribers.ts");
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

test("normalizeEmail：支持多级域名、拒绝明显非法与超长", () => {
  assert.equal(subs.normalizeEmail("  Foo@Example.COM "), "foo@example.com");
  assert.equal(subs.normalizeEmail("a@b.co"), "a@b.co");
  // 多级域名（评审抓过的缺陷：旧正则把 . 排除在域名字符类外，高校/企业邮箱全被拒）
  for (const good of [
    "a@mail.ustc.edu.cn",
    "a@stu.pku.edu.cn",
    "a@vip.sina.com",
    "x.y+z@sub.a-b.com",
  ]) {
    assert.equal(subs.normalizeEmail(good), good, `应接受：${good}`);
  }
  for (const bad of [
    "",
    "  ",
    "no-at",
    "a@",
    "@b.com",
    "a@b",
    "a b@c.com",
    "a@b.c",
    "<a@b.com>",
    "a@-b.com",
    "a@b..com",
  ]) {
    assert.equal(subs.normalizeEmail(bad), null, `应拒绝：${bad}`);
  }
  assert.equal(subs.normalizeEmail(`${"x".repeat(250)}@a.com`), null);
  assert.equal(subs.normalizeEmail(undefined), null);
  assert.equal(subs.normalizeEmail(123), null);
});

test("双 opt-in：未确认不进发送列表，确认后才可发，退订后不可复活", async () => {
  await freshDb();
  const first = await subs.subscribeEmail("a@example.com");
  assert.equal(first.status, "pending");
  assert.match(first.token, /^[0-9a-f]{48}$/, "token 必须是 48 位十六进制");
  // 未确认：统计里是 pending，不进发送列表
  assert.deepEqual(await subs.subscriberStats(), {
    total: 1,
    active: 0,
    pending: 1,
    unsubscribed: 0,
  });
  assert.equal((await subs.listActiveSubscribers()).length, 0, "未确认不得发送");

  // 重复提交（大小写不同）仍是 pending，且 token 不变（重发同一封确认信）
  const again = await subs.subscribeEmail("A@Example.com");
  assert.equal(again.status, "pending");
  assert.equal(again.token, first.token);

  // 确认后才进发送列表
  assert.equal(await subs.confirmByToken(first.token), true);
  assert.equal(await subs.confirmByToken(first.token), true, "重复确认幂等");
  assert.equal((await subs.subscriberStats()).active, 1);
  assert.equal((await subs.listActiveSubscribers()).length, 1);

  // 已确认用户再次提交 → already（不再发确认信）
  assert.equal((await subs.subscribeEmail("a@example.com")).status, "already");

  // 退订：立刻移出列表
  assert.equal(await subs.unsubscribeByToken(first.token), true);
  assert.equal((await subs.subscriberStats()).unsubscribed, 1);
  assert.equal((await subs.listActiveSubscribers()).length, 0);
  assert.equal(await subs.unsubscribeByToken(first.token), true, "重复退订幂等");
  assert.equal(await subs.unsubscribeByToken("deadbeef"), false, "非法 token 无效");
  // 已退订的地址不得靠旧确认链接复活
  assert.equal(await subs.confirmByToken(first.token), false, "退订后确认无效");

  // 重新订阅：回到 pending，需要再次确认
  const back = await subs.subscribeEmail("a@example.com");
  assert.equal(back.status, "resubscribe");
  assert.equal(back.token, first.token, "token 不变");
  assert.equal((await subs.listActiveSubscribers()).length, 0, "复活也要重新确认");
  assert.equal(await subs.confirmByToken(first.token), true);
  assert.equal((await subs.listActiveSubscribers()).length, 1);
});

test("tokenExists / pendingByToken：退订页渲染用，无副作用", async () => {
  await freshDb();
  const outcome = await subs.subscribeEmail("b@example.com");
  if (outcome.status === "invalid") throw new Error("合法邮箱不应被判 invalid");
  assert.equal(outcome.status, "pending");
  const token = outcome.token;
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.equal(await subs.tokenExists(token), true);
  assert.equal(await subs.pendingByToken(token), true);
  // 只是查询，不应改变状态
  assert.equal((await subs.subscriberStats()).pending, 1);
  assert.equal(await subs.tokenExists("bad"), false);
  assert.equal(await subs.tokenExists("0".repeat(48)), false, "格式合法但不存在");
});

test("确认链接 30 天有效，过期拒绝；公平轮转按最久未发优先", async () => {
  await freshDb();
  // 过期：把 created_at 改成 40 天前 → 确认被拒
  const stale = await subs.subscribeEmail("stale@example.com");
  if (stale.status === "invalid") throw new Error("不应 invalid");
  await db.run(`UPDATE email_subscribers SET created_at = ? WHERE email = ?`, [
    new Date(Date.now() - 40 * 86_400_000 - 8 * 3600_000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " "),
    "stale@example.com",
  ]);
  assert.equal(await subs.confirmByToken(stale.token), false, "40 天前的确认链接应过期");

  // 未过期：30 天内可确认
  const fresh = await subs.subscribeEmail("fresh@example.com");
  if (fresh.status === "invalid") throw new Error("不应 invalid");
  assert.equal(await subs.confirmByToken(fresh.token), true);

  // 公平轮转：a 从未发过、b 昨天发过 → a 排前面
  const a = await subs.subscribeEmail("a@example.com");
  const b = await subs.subscribeEmail("b@example.com");
  if (a.status === "invalid" || b.status === "invalid") throw new Error("不应 invalid");
  await subs.confirmByToken(a.token);
  await subs.confirmByToken(b.token);
  await subs.markSubscriberSent("b@example.com");
  const order = await subs.listActiveSubscribers(10);
  const emails = order.map((s) => s.email);
  assert.equal(emails[0], "fresh@example.com", "从未发过的排最前");
  assert.ok(
    emails.indexOf("a@example.com") < emails.indexOf("b@example.com"),
    "已发过 1 次的 b 应排在从未发过的 a 之后"
  );
});

test("digest 选品：近 24h 有点击优先，不足用最新补，最多 8 条", async () => {
  await freshDb();
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const wall = (d: Date) => {
    const shifted = new Date(d.getTime() + 8 * 3600_000);
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(
      shifted.getUTCDate()
    )} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
  };
  const recent = wall(now);
  const old = wall(new Date(now.getTime() - 48 * 3600_000));

  // 3 条有点击（24h 内，点击数递增）+ 10 条无点击（24h 内）+ 1 条 48h 前
  for (let i = 1; i <= 3; i++) {
    await db.run(
      `INSERT INTO posts (channel_id, title, content, status, published_at, created_at)
       VALUES (1, ?, 'x', 'published', ?, ?)`,
      [`hot-${i}`, recent, recent]
    );
    const id = Number((await db.one<{ id: number }>(`SELECT last_insert_rowid() AS id`))?.id ?? 0);
    for (let k = 0; k <= i; k++) {
      await db.run(`INSERT INTO link_clicks (post_id, link_id, created_at) VALUES (?, 1, ?)`, [
        id,
        recent,
      ]);
    }
  }
  for (let i = 1; i <= 10; i++) {
    await db.run(
      `INSERT INTO posts (channel_id, title, content, status, published_at, created_at)
       VALUES (1, ?, 'x', 'published', ?, ?)`,
      [`fresh-${i}`, recent, recent]
    );
  }
  await db.run(
    `INSERT INTO posts (channel_id, title, content, status, published_at, created_at)
     VALUES (1, 'too-old', 'x', 'published', ?, ?)`,
    [old, old]
  );

  // 用生产脚本同一份实现（scripts/digest-core.mjs），直连同一个库文件
  const conn = new Database(DB_FILE, { readonly: true });
  try {
    const items = core.pickDigestItems(conn, wall(new Date(now.getTime() - 24 * 3600_000)));
    assert.equal(items.length, 8, "满额 8 条");
    assert.equal(items[0].title, "hot-3", "点击最多的排第一");
    assert.ok(
      items.slice(0, 3).every((i) => i.title.startsWith("hot-")),
      "有点击的 3 条必须全部入选"
    );
    assert.equal(
      items.some((i) => i.title === "too-old"),
      false,
      "48h 前的帖子不得入选"
    );
  } finally {
    conn.close();
  }
});

test("digest 模板：纯文本含退订链接，HTML 转义标题防注入", () => {
  const items = [
    {
      id: 1,
      title: "<script>alert(1)</script>",
      channelName: "频道",
      price: "9.9",
      publishedAt: "",
    },
  ];
  const text = core.digestText(items, "https://x.test", "https://x.test/api/unsubscribe?t=abc");
  assert.match(text, /https:\/\/x\.test\/p\/1/);
  assert.match(text, /一键退订：https:\/\/x\.test\/api\/unsubscribe\?t=abc/);

  const html = core.digestHtml(items, "https://x.test", "https://x.test/api/unsubscribe?t=abc");
  assert.equal(html.includes("<script>alert(1)</script>"), false, "标题必须转义，不能原样注入");
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /unsubscribe\?t=abc/);
});

test("pendingByToken 只认有效且待确认：过期/已确认均 false，fresh 未确认仍 true", async () => {
  await freshDb();
  // 与「确认链接 30 天有效」同一口径：40 天前的未确认行视为已过期
  const stale = await subs.subscribeEmail("stale-pending@example.com");
  if (stale.status === "invalid") throw new Error("不应 invalid");
  await db.run(`UPDATE email_subscribers SET created_at = ? WHERE email = ?`, [
    new Date(Date.now() - 40 * 86_400_000 - 8 * 3600_000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " "),
    "stale-pending@example.com",
  ]);
  assert.equal(await subs.pendingByToken(stale.token), false, "过期未确认 token 不再是 pending");

  const fresh = await subs.subscribeEmail("fresh-pending@example.com");
  if (fresh.status === "invalid") throw new Error("不应 invalid");
  assert.equal(await subs.pendingByToken(fresh.token), true, "fresh 未确认仍为 pending");

  assert.equal(await subs.confirmByToken(fresh.token), true);
  assert.equal(await subs.pendingByToken(fresh.token), false, "已确认 token 不再是 pending");
});

test("并发同邮箱订阅：两路均 resolve 且 token 相等（CON-06）", async () => {
  await freshDb();
  // 修复前：两路 SELECT 均返回空 → 后一路 INSERT 撞 UNIQUE(email) 抛错使 Promise.all reject。
  // 修复后：INSERT ... ON CONFLICT(email) DO NOTHING 原子占坑 + 读回胜出行 token。
  const [a, b] = await Promise.all([
    subs.subscribeEmail("race@example.com"),
    subs.subscribeEmail("race@example.com"),
  ]);
  assert.equal(a.status, "pending", "第一路应返回 pending");
  assert.equal(b.status, "pending", "第二路应返回 pending，不得抛唯一约束异常");
  assert.equal(a.token, b.token, "并发两路必须拿到同一个 token");
  assert.equal((await subs.subscriberStats()).total, 1, "同邮箱并发只应落一行");
});
