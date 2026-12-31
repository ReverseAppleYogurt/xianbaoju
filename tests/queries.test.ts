/**
 * 查询层（queries.ts）写路径与分页/搜索 SQL 的回归测试。
 *
 * 与 ingest.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 每个用例前删库 + 重置 globalThis.__zhxb + 清进程内读缓存，不写真实数据库、不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { cached, invalidateReadCache } from "../src/lib/cache.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-queries-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;
let channelId = 0;
let seq = 0;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  // CI 可能全局导出 SEED_DEMO=1（冒烟用），测试库必须保持干净；
  // 否则 freshDb() 会种入演示数据，「新库不应带演示数据」等断言集体假红。
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  // 同 ingest.test.ts：better-sqlite3 持有文件句柄，必须显式关闭后才能在 Windows 上删目录
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 每个用例一个全新的空库 */
async function freshDb(): Promise<void> {
  await db.closeStore();
  fs.rmSync(DB_FILE, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-wal`, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-shm`, { force: true, maxRetries: 10, retryDelay: 50 });
  invalidateReadCache();
  seq = 0;
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0, "新库不应带演示数据");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

async function seedPost(input: {
  title: string;
  content?: string;
  publishedAt?: string;
  status?: string;
}): Promise<number> {
  seq += 1;
  const at = input.publishedAt ?? stampMinutesAgo(0);
  return db.insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', '', ?, 0, 0, 0, 0, ?, ?, ?)`,
    [
      channelId,
      input.title,
      input.content ?? input.title,
      input.status ?? "published",
      at,
      `test-${seq}`,
      at,
    ]
  );
}

function idsOf(items: { id: number }[]): number[] {
  return items.map((item) => item.id);
}

test("列表分页：page=0/-1 归一到第 1 页，整数页拼起来不重不漏", async () => {
  await freshDb();
  for (let i = 1; i <= 5; i++) {
    await seedPost({ title: `分页测试线报 ${i}`, publishedAt: stampMinutesAgo(10 - i) });
  }

  const first = await queries.listPosts({ page: 0, pageSize: 2 });
  const negative = await queries.listPosts({ page: -1, pageSize: 2 });
  assert.equal(first.page, 1);
  assert.equal(negative.page, 1);
  assert.deepEqual(idsOf(first.items), idsOf(negative.items));
  assert.equal(first.items.length, 2);

  const collected: number[] = [];
  for (const page of [1, 2, 3]) {
    const res = await queries.listPosts({ page, pageSize: 2 });
    assert.equal(res.total, 5);
    assert.equal(res.pages, 3);
    collected.push(...idsOf(res.items));
  }
  assert.equal(collected.length, 5);
  assert.equal(new Set(collected).size, 5, "各页拼起来应当正好覆盖全量，不重不漏");
});

test("列表分页：page=2.5 不返回重复行，total/pages 仍然正确", async () => {
  await freshDb();
  for (let i = 1; i <= 5; i++) {
    await seedPost({ title: `小数页码线报 ${i}`, publishedAt: stampMinutesAgo(10 - i) });
  }

  const res = await queries.listPosts({ page: 2.5, pageSize: 2 });
  assert.ok(Number.isFinite(res.page) && res.page >= 1, `page 应是合法数字，实际 ${res.page}`);
  assert.equal(res.total, 5);
  assert.equal(res.pages, 3);
  const ids = idsOf(res.items);
  assert.equal(new Set(ids).size, ids.length, "同一页内不能出现重复行");
  assert.ok(res.items.length <= 2, "不能突破 pageSize");
});

test("列表分页：page 超过总页数时返回空列表，pages 仍然正确", async () => {
  await freshDb();
  for (let i = 1; i <= 3; i++) {
    await seedPost({ title: `越界测试线报 ${i}`, publishedAt: stampMinutesAgo(10 - i) });
  }

  const res = await queries.listPosts({ page: 99, pageSize: 2 });
  assert.deepEqual(res.items, []);
  assert.equal(res.total, 3);
  assert.equal(res.pages, 2);
  assert.ok(res.page <= 200, "页码应被夹在上限内");
});

test('搜索：q="%" 只匹配字面量百分号，q="" 不过滤，q="_" 不是通配符', async () => {
  await freshDb();
  await seedPost({ title: "全场通用 折扣5% 券后更划算" });
  await seedPost({ title: "满199减30 券后19.9元" });

  const percent = await queries.listPosts({ q: "%", pageSize: 50 });
  assert.equal(percent.total, 1, "LIKE 未转义时 q=% 会匹配全表");
  assert.equal(percent.items.length, 1);
  assert.ok(percent.items[0].title.includes("%"));

  const blank = await queries.listPosts({ q: "", pageSize: 50 });
  assert.equal(blank.total, 2, "空关键词不应过滤任何帖子");

  const underscore = await queries.listPosts({ q: "_", pageSize: 50 });
  assert.equal(underscore.total, 0, "_ 也是 LIKE 通配符，必须当字面量");
});

test("删除帖子：子表（链接/评论/收藏/已读/点击/推送日志）不留孤儿行（B11）", async () => {
  await freshDb();
  const keep = await seedPost({ title: "保留的线报 29.9元" });
  const victim = await seedPost({ title: "要删除的线报 19.9元" });

  for (const id of [keep, victim]) {
    const linkId = await db.insert(
      `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks)
       VALUES (?, 'https://u.jd.com/x', 'https://u.jd.com/x', '直达链接', 0)`,
      [id]
    );
    await db.run(
      `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 1)`,
      [id, linkId, stampMinutesAgo(1)]
    );
    await db.run(
      `INSERT INTO comments (post_id, author, content, status, created_at)
       VALUES (?, '路人', '测', 'published', ?)`,
      [id, stampMinutesAgo(1)]
    );
    await db.run(`INSERT INTO favorites (user_id, post_id, created_at) VALUES (1, ?, ?)`, [
      id,
      stampMinutesAgo(1),
    ]);
    await db.run(`INSERT INTO read_marks (user_id, post_id, created_at) VALUES (1, ?, ?)`, [
      id,
      stampMinutesAgo(1),
    ]);
    await db.run(
      `INSERT INTO push_logs (channel_id, post_id, type, status, detail, created_at)
       VALUES (1, ?, 'bark', 'ok', '', ?)`,
      [id, stampMinutesAgo(1)]
    );
    await db.run(
      `INSERT INTO post_images (post_id, url, width, height, sort, source, hash, status, created_at)
       VALUES (?, 'https://wx1.sinaimg.cn/mw2000/x.jpg', 0, 0, 0, 'collect', '', 'ok', ?)`,
      [id, stampMinutesAgo(1)]
    );
  }

  await queries.deletePost(victim);

  for (const table of [
    "post_links",
    "link_clicks",
    "comments",
    "favorites",
    "read_marks",
    "push_logs",
    "post_images",
  ]) {
    assert.equal(
      await countRows(`SELECT COUNT(*) AS c FROM ${table} WHERE post_id = ?`, [victim]),
      0,
      `${table} 里 victim 的行应被清掉`
    );
    assert.equal(
      await countRows(`SELECT COUNT(*) AS c FROM ${table} WHERE post_id = ?`, [keep]),
      1,
      `${table} 不应误删别的帖子`
    );
  }
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts WHERE id = ?", [keep]), 1);
});

test("详情图集：按 sort 返回，隐藏图 / 通用封面被过滤", async () => {
  await freshDb();
  const id = await seedPost({ title: "多图线报" });
  await db.run(`UPDATE posts SET image = ? WHERE id = ?`, [
    "https://wx1.sinaimg.cn/mw2000/legacy.jpg",
    id,
  ]);

  const rows: [string, number, string][] = [
    ["https://wx1.sinaimg.cn/mw2000/2.jpg", 2, "ok"],
    ["https://wx1.sinaimg.cn/mw2000/0.jpg", 0, "ok"],
    ["https://wx1.sinaimg.cn/mw2000/hidden.jpg", 1, "hidden"],
    ["https://new.xianbao.fun/zb_users/theme/xianbao_theme/image/og-cover.png", 3, "ok"],
  ];
  for (const [url, sort, status] of rows) {
    await db.run(
      `INSERT INTO post_images (post_id, url, width, height, sort, source, hash, status, created_at)
       VALUES (?, ?, 0, 0, ?, 'collect', '', ?, ?)`,
      [id, url, sort, status, stampMinutesAgo(1)]
    );
  }

  const post = await queries.getPost(id);
  assert.deepEqual(
    post?.images.map((img) => img.url),
    ["https://wx1.sinaimg.cn/mw2000/0.jpg", "https://wx1.sinaimg.cn/mw2000/2.jpg"]
  );
});

test("详情图集：没有 post_images 时回退 posts.image", async () => {
  await freshDb();
  const id = await seedPost({ title: "单图老帖" });
  await db.run(`UPDATE posts SET image = ? WHERE id = ?`, [
    "https://wx1.sinaimg.cn/mw2000/legacy.jpg",
    id,
  ]);

  const post = await queries.getPost(id);
  assert.equal(post?.images.length, 1);
  assert.equal(post?.images[0].source, "legacy");
  assert.equal(post?.images[0].url, "https://wx1.sinaimg.cn/mw2000/legacy.jpg");
});

test("详情页链接排序：已转链（provider 非空）的行必须排在 links[0]", async () => {
  await freshDb();
  const id = await seedPost({ title: "京东好价 7.8 元" });
  // 模拟 ingest 的真实写入顺序：先采集原链（id 小），再联盟转链行（id 大）
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
     VALUES (?, ?, ?, ?, 0, '')`,
    [
      id,
      "https://item.jd.com/100207553379.html",
      "https://item.jd.com/100207553379.html",
      "京东直达链接",
    ]
  );
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
     VALUES (?, ?, ?, ?, 0, 'jd')`,
    [id, "https://u.jd.com/eGeOky3", "https://u.jd.com/ours123", "去京东购买"]
  );

  const post = await queries.getPost(id);
  assert.equal(post?.links.length, 2);
  // 详情页只用 links[0] 渲染按钮，排不到第一等于转链白做
  assert.equal(post?.links[0]?.label, "去京东购买");
  assert.equal(post?.links[0]?.target_url, "https://u.jd.com/ours123");
});

test("列表排序：有我方转链的帖子排在无转链帖之前，组内仍按发布时间倒序", async () => {
  await freshDb();
  const oldMonetized = await seedPost({
    title: "老的可转链线报",
    publishedAt: stampMinutesAgo(60),
  });
  const newPlain = await seedPost({
    title: "新的不可转链线报",
    publishedAt: stampMinutesAgo(1),
  });
  const midPlain = await seedPost({
    title: "中等不可转链线报",
    publishedAt: stampMinutesAgo(30),
  });
  const newestMonetized = await seedPost({
    title: "最新可转链线报",
    publishedAt: stampMinutesAgo(0),
  });

  for (const id of [oldMonetized, newestMonetized]) {
    await db.insert(
      `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
       VALUES (?, 'https://u.jd.com/x', 'https://union-click.jd.com/x', '去京东购买', 'jd')`,
      [id]
    );
  }
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://item.jd.com/1.html', 'https://item.jd.com/1.html', '直达链接', '')`,
    [newPlain]
  );

  const list = await queries.listPosts({ pageSize: 50 });
  assert.deepEqual(
    idsOf(list.items),
    [newestMonetized, oldMonetized, newPlain, midPlain],
    "可结算帖整体在前，组内按发布时间倒序"
  );
  assert.equal(list.items.find((p) => p.id === oldMonetized)?.monetizable, 1);
  assert.equal(list.items.find((p) => p.id === newPlain)?.monetizable, 0);
});

test("列表排序：置顶帖仍排最前，即使它没有我方转链", async () => {
  await freshDb();
  const pinned = await seedPost({
    title: "置顶无转链线报",
    publishedAt: stampMinutesAgo(120),
  });
  await db.run("UPDATE posts SET is_pinned = 1 WHERE id = ?", [pinned]);
  const monetized = await seedPost({
    title: "可转链线报",
    publishedAt: stampMinutesAgo(1),
  });
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/x', 'https://union-click.jd.com/x', '去京东购买', 'jd')`,
    [monetized]
  );

  const list = await queries.listPosts({ pageSize: 50 });
  assert.deepEqual(idsOf(list.items), [pinned, monetized]);
});

test("验证码：同一码只能消费一次，发新码不废掉旧码", async () => {
  await freshDb();
  const email = `code-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "111111");
  await queries.saveLoginCode(email, "222222");
  assert.equal(await queries.consumeLoginCode(email, "111111"), true, "旧码应保留到过期");
  assert.equal(await queries.consumeLoginCode(email, "111111"), false, "不能重复消费");
  assert.equal(await queries.consumeLoginCode(email, "222222"), true);
  assert.equal(await queries.consumeLoginCode(email, "222222"), false);
});

test("验证码：并发抢占同一码只允许一次成功（SELECT+UPDATE 回退会红）", async () => {
  await freshDb();
  const email = `race-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "333333");
  const results = await Promise.all(
    Array.from({ length: 3 }, () => queries.consumeLoginCode(email, "333333"))
  );
  assert.equal(results.filter(Boolean).length, 1, "同一个码不能换多次登录");
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM login_codes WHERE used = 1"),
    1,
    "抢占成功后恰好置位一行（code 已改为 HMAC 摘要，不能按明文码查行）"
  );
});

test("验证码：过期码不可用，prune 只清失效码并保留有效码", async () => {
  await freshDb();
  const email = `prune-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "123456");
  const insertCode = (code: string, expires: string, used: number, created: string) =>
    db.insert(
      `INSERT INTO login_codes (email, code, expires_at, used, created_at) VALUES (?, ?, ?, ?, ?)`,
      [email, code, expires, used, created]
    );
  await insertCode("999999", stampMinutesAgo(5), 0, stampMinutesAgo(60));
  await insertCode("888888", stampMinutesAgo(-10), 1, stampMinutesAgo(60));
  await insertCode("777777", stampMinutesAgo(-10), 0, stampMinutesAgo(40 * 24 * 60));
  assert.equal(await queries.consumeLoginCode(email, "999999"), false);
  await queries.pruneOldRecords(1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM login_codes"), 1, "有效码不能被清掉");
  assert.equal(await queries.consumeLoginCode(email, "123456"), true);
});

test("验证码：落库为 HMAC 摘要而非明文（库/备份泄露时验证码不可直接复用）", async () => {
  await freshDb();
  const email = `digest-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "111111");

  const row = await db.one<{ code: string }>("SELECT code FROM login_codes WHERE email = ?", [
    email,
  ]);
  assert.ok(row, "saveLoginCode 后应能查到该行");
  assert.notEqual(row.code, "111111", "code 列不能存明文验证码");
  assert.match(row.code, /^[0-9a-f]{64}$/, "code 列应是 64 位 hex 的 HMAC-SHA256 摘要");

  // 用与 queries.ts 相同的 secret 推导逻辑重算摘要，确认 HMAC 没挂错位置
  const scope = globalThis as unknown as { __zhxbLoginCodeSecret?: string };
  const secret =
    process.env.USER_SECRET?.trim() ||
    process.env.ADMIN_SECRET?.trim() ||
    scope.__zhxbLoginCodeSecret;
  assert.ok(secret, "测试进程应已有推导出的摘要密钥");
  const { createHmac } = await import("node:crypto");
  const expected = createHmac("sha256", secret)
    .update(`${email.trim().toLowerCase()}\u0000111111`)
    .digest("hex");
  assert.equal(row.code, expected, "落库值应等于 HMAC(email \\0 code) 摘要");

  // 明文码仍能正常消费，API 行为不变
  assert.equal(await queries.consumeLoginCode(email, "111111"), true);
  assert.equal(await queries.consumeLoginCode(email, "111111"), false);
});

test("索引：定义列序正确（同名旧索引不能假绿），补列索引已落地", async () => {
  await freshDb();
  const rows = await db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`
  );
  const names = new Set(rows.map((row) => row.name));
  for (const name of [
    "idx_posts_channel_status",
    "idx_posts_source",
    "idx_links_checked",
    "idx_links_broken",
    "idx_clicks_time",
    "idx_runs_time",
    "idx_login_codes_created",
  ]) {
    assert.ok(names.has(name), `缺少索引 ${name}`);
  }
  const channelCols = await db.all<{ name: string }>(
    `PRAGMA index_info('idx_posts_channel_status')`
  );
  assert.deepEqual(
    channelCols.map((c) => c.name),
    ["channel_id", "status", "is_pinned", "published_at", "id"]
  );
  const linkCols = await db.all<{ name: string }>(`PRAGMA index_info('idx_links_broken')`);
  assert.deepEqual(
    linkCols.map((c) => c.name),
    ["is_broken", "checked_at"]
  );
});

test("缓存失效：in-flight 旧查询不能把陈旧值写回", async () => {
  let release: ((v: number) => void) | undefined;
  const gate = new Promise<number>((resolve) => {
    release = resolve;
  });
  const key = `inflight-${Date.now()}`;
  const pending = cached(key, 60_000, async () => gate);
  await Promise.resolve();
  invalidateReadCache();
  release?.(1);
  assert.equal(await pending, 1);
  assert.equal(await cached(key, 60_000, async () => 999), 999, "失效后必须重新查询");
});

test("缓存失效：旧任务结束不能删掉新任务的 in-flight 登记", async () => {
  const key = `inflight-race-${Date.now()}`;
  let releaseA: ((v: number) => void) | undefined;
  let releaseB: ((v: number) => void) | undefined;
  const gateA = new Promise<number>((resolve) => {
    releaseA = resolve;
  });
  const gateB = new Promise<number>((resolve) => {
    releaseB = resolve;
  });
  let calls = 0;
  const a = cached(key, 60_000, async () => {
    calls += 1;
    return gateA;
  });
  await Promise.resolve();
  invalidateReadCache();
  const b = cached(key, 60_000, async () => {
    calls += 1;
    return gateB;
  });
  releaseA?.(1);
  assert.equal(await a, 1);
  const c = cached(key, 60_000, async () => {
    calls += 1;
    return 3;
  });
  releaseB?.(2);
  assert.equal(await b, 2);
  assert.equal(await c, 2, "c 必须复用仍在 flight 的 b");
  assert.equal(calls, 2, "不能因旧任务结束而重复执行 fn");
});

test("缓存：fn 同步抛错后不复用 rejected promise，后续调用成功", async () => {
  const key = `sync-throw-${Date.now()}`;
  let calls = 0;
  const boom: () => Promise<string> = () => {
    calls += 1;
    throw new Error("boom");
  };
  await assert.rejects(cached(key, 60_000, boom), /boom/);
  const g = globalThis as unknown as { __zhxbCacheInflight?: Map<string, unknown> };
  assert.equal(g.__zhxbCacheInflight?.has(key), false, "同步抛错后必须清掉 in-flight 登记");
  assert.equal(await cached(key, 60_000, async () => "ok"), "ok", "不能复用 rejected promise");
  assert.equal(await cached(key, 60_000, async () => "still-ok"), "ok", "成功结果应正常缓存");
  assert.equal(calls, 1);
});

test("详情图集：legacy 回退不接受 http / IP 字面量图片", async () => {
  await freshDb();
  const id = await seedPost({ title: "脏 legacy 图" });
  await db.run(`UPDATE posts SET image = ? WHERE id = ?`, ["http://127.0.0.1/pixel.jpg", id]);
  assert.deepEqual((await queries.getPost(id))?.images, []);
});

test("同步事务：回调抛错整体回滚", async () => {
  await freshDb();
  const id = await seedPost({ title: "事务回滚测试" });
  await assert.rejects(
    db.transaction((conn) => {
      conn.run(
        `INSERT INTO post_images (post_id, url, sort, source, hash, status, created_at)
         VALUES (?, ?, 0, 'collect', '', 'ok', ?)`,
        [id, "https://new-cdn.example.com/tx.jpg", stampMinutesAgo(0)]
      );
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_images"), 0);
});

test("同步事务：async 回调必须被拒绝且不留半截写入", async () => {
  await freshDb();
  const id = await seedPost({ title: "异步事务测试" });
  await assert.rejects(
    db.transaction(async (conn) => {
      conn.run(
        `INSERT INTO post_images (post_id, url, sort, source, hash, status, created_at)
         VALUES (?, ?, 0, 'collect', '', 'ok', ?)`,
        [id, "https://new-cdn.example.com/async.jpg", stampMinutesAgo(0)]
      );
      await Promise.resolve();
    }),
    /必须同步执行/
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_images"), 0);
});

test("写批次：四个写入口批内都不失效，结束/异常统一失效一次", async () => {
  await freshDb();
  const id = await seedPost({ title: "批次缓存测试" });
  const key = `batch-${Date.now()}`;
  let calls = 0;
  const read = () => cached(key, 60_000, async () => ++calls);
  assert.equal(await read(), 1);

  await db.withWriteBatch(async () => {
    await db.run(`UPDATE posts SET pv = pv + 1 WHERE id = ?`, [id]);
    await db.insert(
      `INSERT INTO post_images (post_id, url, sort, source, hash, status, created_at)
       VALUES (?, ?, 0, 'collect', '', 'ok', ?)`,
      [id, "https://new-cdn.example.com/batch.jpg", stampMinutesAgo(0)]
    );
    await db.runWithChanges(`UPDATE posts SET pv = pv + 1 WHERE id = ?`, [id]);
    await db.transaction((conn) => {
      conn.run(`UPDATE posts SET pv = pv + 1 WHERE id = ?`, [id]);
    });
    assert.equal(await read(), 1, "批内任何写入都不该清掉全站读缓存");
  });
  assert.equal(await read(), 2, "批次结束必须失效缓存");

  const key2 = `batch-fail-${Date.now()}`;
  let calls2 = 0;
  const read2 = () => cached(key2, 60_000, async () => ++calls2);
  assert.equal(await read2(), 1);
  await assert.rejects(
    db.withWriteBatch(async () => {
      await db.run(`UPDATE posts SET pv = pv + 1 WHERE id = ?`, [id]);
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(await read2(), 2, "异常批次也必须解除抑制，不能永久不失效");
});

test("人工审核标记：setPostStatus reviewed=true 写 reviewed_at，默认不写", async () => {
  await freshDb();
  const auto = await seedPost({ title: "采集入库帖", status: "published" });
  const manual = await seedPost({ title: "人工审核帖", status: "draft" });
  await queries.setPostStatus(auto, "draft");
  assert.equal(
    (await db.one<{ reviewed_at: string }>("SELECT reviewed_at FROM posts WHERE id = ?", [auto]))
      ?.reviewed_at,
    "",
    "系统改状态不应写 reviewed_at"
  );
  await queries.setPostStatus(manual, "published", true);
  const reviewedAt = (
    await db.one<{ reviewed_at: string }>("SELECT reviewed_at FROM posts WHERE id = ?", [manual])
  )?.reviewed_at;
  assert.ok(reviewedAt && reviewedAt.length > 0, "人工审核应写 reviewed_at 时间戳");
});

test("用户反馈把已发布帖转回人工队列，并打上 feedback-pending 标记", async () => {
  await freshDb();
  const id = await seedPost({ title: "被举报线报", status: "published" });
  assert.equal(await queries.returnPostToManualReview(id), true);
  const row = await db.one<{ status: string; reviewed_at: string }>(
    "SELECT status, reviewed_at FROM posts WHERE id = ?",
    [id]
  );
  assert.equal(row?.status, "draft");
  assert.equal(row?.reviewed_at, "feedback-pending");
  assert.equal(await queries.returnPostToManualReview(id), false, "重复反馈不应重复转入");
  const candidates = await queries.listAutoReviewCandidates(50);
  assert.equal(
    candidates.some((p) => p.id === id),
    false,
    "反馈转入的人工队列不能被自动审核候选捞走"
  );
});

test("同帖满 2 个不同反馈者才下架；同一人重复举报不累计", async () => {
  await freshDb();
  const id = await seedPost({ title: "双人举报测试", status: "published" });

  const first = await queries.applyFeedbackReport({ postId: id, reporterKey: "reporter-a" });
  assert.equal(first.count, 1, "第一位反馈者应计数");
  assert.equal(first.reached, false, "1 人不应触发下架");
  assert.equal(first.takenDown, false);
  assert.equal(
    (await db.one<{ status: string }>("SELECT status FROM posts WHERE id = ?", [id]))?.status,
    "published",
    "1 人举报时帖子仍应在线"
  );

  const duplicate = await queries.applyFeedbackReport({ postId: id, reporterKey: "reporter-a" });
  assert.equal(duplicate.count, 1, "同一反馈者重复举报只算一次");
  assert.equal(duplicate.takenDown, false);

  const second = await queries.applyFeedbackReport({ postId: id, reporterKey: "reporter-b" });
  assert.equal(second.count, 2, "第二位不同反馈者应计数");
  assert.equal(second.reached, true, "2 人达到阈值");
  assert.equal(second.takenDown, true);
  const row = await db.one<{ status: string; reviewed_at: string }>(
    "SELECT status, reviewed_at FROM posts WHERE id = ?",
    [id]
  );
  assert.equal(row?.status, "draft");
  assert.equal(row?.reviewed_at, "feedback-pending");
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM feedback_reports WHERE post_id = ?", [id]),
    2
  );
});

test("已转入人工队列的举报帖仍可一键撤下", async () => {
  await freshDb();
  const id = await seedPost({ title: "举报后进人工队列", status: "published" });
  await queries.returnPostToManualReview(id);
  const fid = await queries.addFeedback({
    content: "券已失效",
    contact: "",
    pageUrl: "",
    postId: id,
  });
  assert.equal(await queries.resolveFeedbackReport(fid, id), true);
  assert.equal(
    (await db.one<{ status: string }>("SELECT status FROM posts WHERE id = ?", [id]))?.status,
    "trash"
  );
});

test("人工审核标记：posts.reviewed_at 列存在且默认空串", async () => {
  await freshDb();
  const cols = await db.all<{ name: string }>("PRAGMA table_info(posts)");
  assert.ok(
    cols.find((c) => c.name === "reviewed_at"),
    "posts 表应有 reviewed_at 列"
  );
  const id = await seedPost({ title: "默认空串检查" });
  assert.equal(
    (await db.one<{ reviewed_at: string }>("SELECT reviewed_at FROM posts WHERE id = ?", [id]))
      ?.reviewed_at,
    ""
  );
});

test("人工恢复回收站帖写入 reviewed_at（不被启动复检打回）", async () => {
  await freshDb();
  const id = await seedPost({ title: "回收站恢复测试", status: "trash" });
  await queries.restoreTrashedPost(id);
  const row = await db.one<{ status: string; reviewed_at: string }>(
    "SELECT status, reviewed_at FROM posts WHERE id = ?",
    [id]
  );
  assert.equal(row?.status, "published");
  assert.ok(row?.reviewed_at && row.reviewed_at.length > 0, "人工恢复应写 reviewed_at");
});

test("自动审核 approve 写入 reviewed_at（自审成果不被启动复检覆盖）", async () => {
  await freshDb();
  const id = await seedPost({ title: "自审通过测试", status: "draft" });
  const applied = await db.applyAutoReviewAtomic({
    postId: id,
    nextStatus: "published",
    log: {
      postTitle: "自审通过测试",
      postContent: "",
      postSourceUrl: "",
      action: "approve",
      reasons: "test",
      mode: "enforce",
      engine: "ai",
      signal: "{}",
      createdAt: "2026-11-22 12:00:00",
    },
  });
  assert.equal(applied, 1);
  const row = await db.one<{ status: string; reviewed_at: string }>(
    "SELECT status, reviewed_at FROM posts WHERE id = ?",
    [id]
  );
  assert.equal(row?.status, "published");
  assert.equal(row?.reviewed_at, "2026-11-22 12:00:00", "自审 approve 应写 reviewed_at");
});

test("冷却集只取最近审核的 N 个 post_id（LIMIT 不截到任意旧子集）", async () => {
  await freshDb();
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) {
    const id = await seedPost({ title: `冷却集测试 ${i}` });
    ids.push(id);
    await db.insert(
      `INSERT INTO auto_review_log (post_id, action, created_at) VALUES (?, 'shadow', ?)`,
      [id, stampMinutesAgo(5 - i)]
    );
  }
  const cooled = await queries.listRecentAutoReviewedIds(60, 2);
  // 最近审核的是 i=5、i=4（created_at 最新），不是最早的 i=0、i=1
  assert.equal(cooled.size, 2);
  assert.ok(cooled.has(ids[5]) && cooled.has(ids[4]), "应取最近审核的 2 个，而非任意子集");
});

test("失效举报处理：反馈关单与撤帖在同一事务，帖子已撤下时不谎报成功", async () => {
  await freshDb();
  const id = await seedPost({ title: "被举报失效的线报", status: "published" });
  const fid = await db.insert(
    `INSERT INTO feedback (content, post_id, status, created_at) VALUES (?, ?, 'open', ?)`,
    ["举报：券已失效", id, stampMinutesAgo(0)]
  );

  assert.equal(await queries.resolveFeedbackReport(fid, id), true, "首次处理应成功撤帖");
  assert.equal(
    (await db.one<{ status: string }>("SELECT status FROM feedback WHERE id = ?", [fid]))?.status,
    "resolved"
  );
  assert.equal(
    (await db.one<{ status: string }>("SELECT status FROM posts WHERE id = ?", [id]))?.status,
    "trash"
  );

  // 帖子已被他人撤下后再处理同一反馈：反馈已非 open，返回 false 且不再写库
  assert.equal(await queries.resolveFeedbackReport(fid, id), false, "已处理反馈不得重复返回成功");

  // 回滚分支：反馈仍 open 但帖子已非 published → throw 回滚，反馈必须仍为 open（不被半写关掉）
  const id2 = await seedPost({ title: "并发被撤的线报", status: "trash" });
  const fid2 = await db.insert(
    `INSERT INTO feedback (content, post_id, status, created_at) VALUES (?, ?, 'open', ?)`,
    ["举报：并发撤帖", id2, stampMinutesAgo(0)]
  );
  await assert.rejects(() => queries.resolveFeedbackReport(fid2, id2), /回滚/);
  assert.equal(
    (await db.one<{ status: string }>("SELECT status FROM feedback WHERE id = ?", [fid2]))?.status,
    "open",
    "帖子已非 published 时反馈关单必须随事务回滚"
  );
});

test("干净点击展示：FEED_SELECT/getPost 保留 clicks 并新增 clicks_clean", async () => {
  await freshDb();
  const id = await seedPost({ title: "干净点击展示线报" });
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://a.test', 'https://a.test', '历史链接', 7, 3)`,
    [id]
  );
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://b.test', 'https://b.test', '转链', 5, 2)`,
    [id]
  );

  const list = await queries.listPosts({ pageSize: 50 });
  const item = list.items.find((p) => p.id === id);
  assert.equal(item?.clicks, 12, "历史 clicks 必须保留");
  assert.equal(item?.clicks_clean, 5, "clicks_clean 应汇总干净列");

  const post = await queries.getPost(id);
  assert.equal(post?.clicks, 12);
  assert.equal(post?.clicks_clean, 5);
  assert.deepEqual(
    post?.links.map((link) => [link.clicks, link.clicks_clean]),
    [
      [7, 3],
      [5, 2],
    ]
  );
});

test("getStats：clicks 保留明细存量，clicksClean 为干净累计值", async () => {
  await freshDb();
  const id = await seedPost({ title: "统计口径线报" });
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://a.test', 'https://a.test', '直达链接', 10, 7)`,
    [id]
  );
  for (const isClean of [1, 0]) {
    await db.run(
      `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, ?)`,
      [id, linkId, stampMinutesAgo(1), isClean]
    );
  }

  const stats = await queries.getStats();
  assert.equal(stats.clicks, 2, "clicks 仍为全量 link_clicks 明细存量");
  assert.equal(
    stats.clicksClean,
    7,
    "clicksClean 取 post_links.clicks_clean 累计，不受明细清理影响"
  );
});

test("rankPosts：clean 窗口计数与 score 来源（is_clean=0 不计入）", async () => {
  await freshDb();
  const cleanPost = await seedPost({ title: "干净点击热榜帖" });
  const legacyPost = await seedPost({ title: "历史点击热榜帖" });
  await db.run("UPDATE posts SET hot = 10, pv = 100, pv_clean = 200 WHERE id = ?", [cleanPost]);
  await db.run("UPDATE posts SET hot = 20, pv = 1000, pv_clean = 0 WHERE id = ?", [legacyPost]);

  const cleanLink = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://a.test', 'https://a.test', '直达链接', 2, 2)`,
    [cleanPost]
  );
  const legacyLink = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://b.test', 'https://b.test', '直达链接', 9, 0)`,
    [legacyPost]
  );
  const at = stampMinutesAgo(1);
  for (let i = 0; i < 2; i++) {
    await db.run(
      `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 1)`,
      [cleanPost, cleanLink, at]
    );
  }
  for (let i = 0; i < 5; i++) {
    await db.run(
      `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 0)`,
      [cleanPost, cleanLink, at]
    );
  }
  for (let i = 0; i < 9; i++) {
    await db.run(
      `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 0)`,
      [legacyPost, legacyLink, at]
    );
  }

  const rows = await queries.rankPosts("1h");
  assert.deepEqual(
    rows.map((row) => row.id),
    [legacyPost, cleanPost],
    "score 必须由 clean 窗口 + pv_clean 决定，历史点击不得把旧帖顶上去"
  );
  const cleanRow = rows.find((row) => row.id === cleanPost);
  const legacyRow = rows.find((row) => row.id === legacyPost);
  assert.equal(cleanRow?.window_clicks, 7, "全量对照列仍保留历史点击");
  assert.equal(cleanRow?.window_clicks_clean, 2);
  assert.equal(cleanRow?.pv_clean, 200);
  assert.equal(cleanRow?.score, 2 * 3 + 10 * 2 + 200 * 0.02);
  assert.equal(legacyRow?.window_clicks, 9);
  assert.equal(legacyRow?.window_clicks_clean, 0);
  assert.equal(legacyRow?.score, 20 * 2);
});

test("点击口径说明：干净文案固定，历史说明保留", () => {
  assert.equal(
    queries.CLICK_COUNTER_CLEAN_NOTE,
    "自干净口径启用后（v34/v35/v36 迁移），仅统计非本地/私网且非后台白名单来源的点击"
  );
  assert.match(queries.CLICK_COUNTER_HISTORICAL_NOTE, /历史口径/);
});

function activityInput(
  key: string,
  extra: Partial<Parameters<typeof queries.createActivity>[0]> = {}
) {
  return {
    key,
    title: `活动 ${key}`,
    platform: "京东",
    url: "https://pro.jd.com/mall/active/test",
    color: "#1677ff",
    start_at: stampMinutesAgo(10),
    end_at: stampMinutesAgo(-60 * 24),
    content: "",
    code: "",
    ...extra,
  };
}

test("活动管理：createActivity 默认 official=0，显式 official=1 落库", async () => {
  await freshDb();
  const plain = await queries.createActivity(activityInput("plain"));
  const official = await queries.createActivity(activityInput("official", { official: 1 }));

  const rows = await queries.listActivities();
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get(plain)?.official, 0, "未传 official 时应按 0 落库");
  assert.equal(byId.get(official)?.official, 1, "显式 official=1 应落库");
  assert.equal(byId.size, 2);
});

test("活动管理：官方 / 上下架开关写库后立即在查询可见", async () => {
  await freshDb();
  const id = await queries.createActivity(activityInput("toggle"));

  await queries.toggleActivityOfficial(id, true);
  assert.equal(
    (await queries.listActivities()).find((row) => row.id === id)?.official,
    1,
    "设为官方后后台列表应可见 official=1"
  );
  assert.equal(
    (await queries.getActivitiesWithState()).live.find((row) => row.id === id)?.official,
    1,
    "前台 live 查询也应带出 official=1（缓存需被写路径失效）"
  );

  await queries.toggleActivityOfficial(id, false);
  assert.equal(
    (await queries.listActivities()).find((row) => row.id === id)?.official,
    0,
    "取消官方后应回到 0"
  );

  await queries.toggleActivityActive(id, false);
  assert.equal(
    (await queries.listActivities()).find((row) => row.id === id)?.is_active,
    0,
    "下架后后台列表仍可见该行"
  );
  assert.equal(
    (await queries.getActivitiesWithState()).live.some((row) => row.id === id),
    false,
    "下架活动不应再出现在前台 live 结果"
  );
});

test("monetizable 物化列：post_links 触发器覆盖 insert/update provider/换帖/删除最后一条", async () => {
  await freshDb();
  const a = await seedPost({ title: "触发帖 A" });
  const b = await seedPost({ title: "触发帖 B" });
  const mon = async (id: number) =>
    Number(
      (await db.one<{ m: number }>("SELECT monetizable AS m FROM posts WHERE id = ?", [id]))?.m ??
        -1
    );

  assert.equal(await mon(a), 0, "新帖默认不可结算");
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://item.jd.com/1.html', 'https://item.jd.com/1.html', '直达链接', '')`,
    [a]
  );
  assert.equal(await mon(a), 0, "provider='' 的原链不得误置 1");

  const jd1 = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/x', 'https://union-click.jd.com/x', '去京东购买', 'jd')`,
    [a]
  );
  assert.equal(await mon(a), 1, "插入 provider 非空行应置 1");
  await db.run(`UPDATE post_links SET provider = '' WHERE id = ?`, [jd1]);
  assert.equal(await mon(a), 0, "provider 清空后应回落 0");
  await db.run(`UPDATE post_links SET provider = 'pdd' WHERE id = ?`, [jd1]);
  assert.equal(await mon(a), 1, "provider 由空改非空应重新置 1");

  const jd2 = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/y', 'https://union-click.jd.com/y', '去京东购买', 'jd')`,
    [a]
  );
  await db.run(`DELETE FROM post_links WHERE id = ?`, [jd1]);
  assert.equal(await mon(a), 1, "删除一条后仍有另一条 provider 非空，保持 1");
  await db.run(`DELETE FROM post_links WHERE id = ?`, [jd2]);
  assert.equal(await mon(a), 0, "删除最后一条转链行后必须回落 0");

  const moving = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/z', 'https://union-click.jd.com/z', '去京东购买', 'jd')`,
    [a]
  );
  assert.equal(await mon(a), 1);
  await db.run(`UPDATE post_links SET post_id = ? WHERE id = ?`, [b, moving]);
  assert.equal(await mon(a), 0, "换帖后旧帖应回落 0");
  assert.equal(await mon(b), 1, "换帖后新帖应置 1");
});

test("列表排序：monetizable 索引生效，默认排序无 TEMP B-TREE 且字段与物化列一致", async () => {
  await freshDb();
  const cols = await db.all<{ name: string }>("PRAGMA table_info(posts)");
  assert.ok(
    cols.some((col) => col.name === "monetizable"),
    "posts 应有 monetizable 列"
  );
  const indexes = new Set(
    (
      await db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'"
      )
    ).map((row) => row.name)
  );
  for (const name of [
    "idx_posts_status_pin_mon",
    "idx_posts_channel_pin_mon",
    "idx_posts_status_id",
  ]) {
    assert.ok(indexes.has(name), `缺少索引 ${name}`);
  }

  const oldMonetized = await seedPost({
    title: "老的可转链线报",
    publishedAt: stampMinutesAgo(60),
  });
  const newPlain = await seedPost({ title: "新的普通线报", publishedAt: stampMinutesAgo(1) });
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/x', 'https://union-click.jd.com/x', '去京东购买', 'jd')`,
    [oldMonetized]
  );

  const list = await queries.listPosts({ pageSize: 50 });
  assert.deepEqual(idsOf(list.items), [oldMonetized, newPlain], "可结算帖优先于更新的普通帖");
  assert.equal(list.items.find((p) => p.id === oldMonetized)?.monetizable, 1);
  assert.equal(list.items.find((p) => p.id === newPlain)?.monetizable, 0);
  assert.equal((await queries.getPost(oldMonetized))?.monetizable, 1, "getPost 复用物化列");

  const plan = await db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN
     SELECT p.id FROM posts p JOIN channels c ON c.id = p.channel_id
      WHERE p.status = 'published'
        AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > '2030-01-01 00:00:00')
        AND p.invalid_score < 50
      ORDER BY p.is_pinned DESC, p.monetizable DESC, p.published_at DESC, p.id DESC
      LIMIT 50 OFFSET 0`
  );
  const planText = plan.map((row) => String(row.detail)).join("\n");
  assert.doesNotMatch(planText, /USE TEMP B-TREE/, planText);
  assert.match(planText, /idx_posts_status_pin_mon/, planText);
});

test("失效举报处理：成功后失效读缓存，列表立即不再返回已撤下帖", async () => {
  await freshDb();
  const id = await seedPost({ title: "缓存撤帖测试", status: "published" });
  const before = await queries.listPosts({ pageSize: 50 });
  assert.ok(
    before.items.some((p) => p.id === id),
    "撤帖前列表应包含该帖（同时填充 5s 读缓存）"
  );
  const fid = await db.insert(
    `INSERT INTO feedback (content, post_id, status, created_at) VALUES (?, ?, 'open', ?)`,
    ["举报：券已失效", id, stampMinutesAgo(0)]
  );
  assert.equal(await queries.resolveFeedbackReport(fid, id), true);
  const after = await queries.listPosts({ pageSize: 50 });
  assert.equal(
    after.items.some((p) => p.id === id),
    false,
    "resolveFeedbackReport 必须主动清读缓存，不能等 TTL 过期"
  );
});

test("收藏切换：并发/重复调用不撞 UNIQUE，返回切换后状态且落库一致", async () => {
  await freshDb();
  const postId = await seedPost({ title: "收藏并发测试" });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => queries.toggleFavorite(42, postId))
  );
  assert.deepEqual(results, [true, false, true, false, true], "同一事务内切换应串行交替");
  assert.equal(await queries.isFavorited(42, postId), true);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM favorites WHERE user_id = ? AND post_id = ?", [
      42,
      postId,
    ]),
    1
  );
  assert.equal(await queries.toggleFavorite(42, postId), false, "再次切换应取消收藏");
  assert.equal(await queries.isFavorited(42, postId), false);
});

test("getStats：套 cached('stats', 10_000) 命中缓存，写路径失效后立即重算（PERF-02）", async () => {
  await freshDb();
  const g = globalThis as unknown as { __zhxbCache?: Map<string, unknown> };
  const before = await queries.getStats();
  assert.equal(g.__zhxbCache?.has("stats"), true, "getStats 应写入 stats 缓存键");

  // 用不清缓存的写绕过失效，验证 TTL 内确实命中缓存而非每次全表 COUNT
  await db.runNoCache(
    `INSERT INTO comments (post_id, author, content, status, created_at)
     VALUES (1, 'tester', '缓存命中验证', 'published', ?)`,
    [stampMinutesAgo(0)]
  );
  assert.deepEqual(await queries.getStats(), before, "TTL 内应命中缓存");

  invalidateReadCache();
  const after = await queries.getStats();
  assert.equal(after.comments, before.comments + 1, "失效后必须立即重算");
});

test("评论去重：同一帖同内容并发提交只落一行，不同内容/不同帖正常插入（CON-01）", async () => {
  await freshDb();
  const postId = await seedPost({ title: "评论并发去重测试" });
  const results = await Promise.all([
    queries.addCommentIfNotRecent(postId, "", "同一条评论内容", 10),
    queries.addCommentIfNotRecent(postId, "", "同一条评论内容", 10),
  ]);
  assert.equal(results.filter(Boolean).length, 1, "并发两次只允许一次插入成功");
  assert.equal(results.filter((ok) => !ok).length, 1, "另一路应返回 false（10 分钟重复）");
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM comments WHERE post_id = ? AND content = ?", [
      postId,
      "同一条评论内容",
    ]),
    1,
    "先查后写会双插，事务内去重后应只有 1 行"
  );
  const row = await db.one<{ author: string; status: string; source: string }>(
    "SELECT author, status, source FROM comments WHERE post_id = ? AND content = ?",
    [postId, "同一条评论内容"]
  );
  assert.equal(row?.author, "匿名", "空作者按旧 addComment 口径落匿名");
  assert.equal(row?.status, "published");
  assert.equal(row?.source, "site");

  // 不同内容可正常插入；同一内容换一帖也可正常插入
  assert.equal(
    await queries.addCommentIfNotRecent(postId, "路人", "另一条评论内容", 10),
    true,
    "不同内容不受去重影响"
  );
  const otherPost = await seedPost({ title: "另一帖评论并发去重测试" });
  assert.equal(
    await queries.addCommentIfNotRecent(otherPost, "", "同一条评论内容", 10),
    true,
    "去重窗口按 post_id 隔离"
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM comments"), 3);
});

test("反馈去重：同内容并发提交只落一行并返回 0，不同内容正常插入（CON-01）", async () => {
  await freshDb();
  const input = {
    content: "并发重复反馈内容",
    contact: "wx:test",
    pageUrl: "https://example.com/feedback",
    postId: 0,
  };
  const ids = await Promise.all([
    queries.addFeedbackIfNotRecent(input, 10),
    queries.addFeedbackIfNotRecent(input, 10),
  ]);
  assert.equal(ids.filter((id) => id > 0).length, 1, "并发两次只允许一次插入成功");
  assert.equal(ids.filter((id) => id === 0).length, 1, "另一路应返回 0（重复）");
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM feedback WHERE content = ?", [input.content]),
    1,
    "先查后写会双插，事务内去重后应只有 1 行"
  );
  const row = await db.one<{ contact: string; page_url: string; status: string }>(
    "SELECT contact, page_url, status FROM feedback WHERE content = ?",
    [input.content]
  );
  assert.equal(row?.contact, "wx:test");
  assert.equal(row?.page_url, "https://example.com/feedback");
  assert.equal(row?.status, "open");

  // 不同内容可正常插入并拿到新 id
  const second = await queries.addFeedbackIfNotRecent({ ...input, content: "另一条反馈内容" }, 10);
  assert.ok(second > 0, "不同内容应插入成功并返回正 id");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM feedback"), 2);

  // postId 整数校验照旧：合法正整数入库，脏值归一为 0
  const postId = await seedPost({ title: "反馈关联帖" });
  const linkedId = await queries.addFeedbackIfNotRecent({
    content: "关联帖反馈",
    contact: "",
    pageUrl: "",
    postId,
  });
  assert.ok(linkedId > 0);
  assert.equal(
    (await db.one<{ post_id: number }>("SELECT post_id FROM feedback WHERE id = ?", [linkedId]))
      ?.post_id,
    postId
  );
  const dirtyId = await queries.addFeedbackIfNotRecent({
    content: "脏 postId 反馈",
    contact: "",
    pageUrl: "",
    postId: -3,
  });
  assert.ok(dirtyId > 0);
  assert.equal(
    (await db.one<{ post_id: number }>("SELECT post_id FROM feedback WHERE id = ?", [dirtyId]))
      ?.post_id,
    0,
    "非法 postId 必须归零"
  );
});

test("closeStore：清空 SSE 事件总线 __zhxbBus，subscriberCount 归零且退订安全（CON-05）", async () => {
  await freshDb();
  const bus = await import("../src/lib/bus.ts");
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

test("评论链接：comment_links 独立于 post_links，不影响 monetizable，getComments 附带 links", async () => {
  await freshDb();
  const postId = await seedPost({ title: "评论链接测试" });
  const saved = await queries.addCommentIfNotRecentWithId(postId, "甲", "看这个 [链接] 下单", 10);
  assert.equal(saved.ok, true);
  assert.ok(saved.id > 0);
  const again = await queries.addCommentIfNotRecentWithId(postId, "甲", "看这个 [链接] 下单", 10);
  assert.deepEqual(again, { ok: false, id: 0 });

  const store = await import("../src/lib/comment-link-store.ts");
  await store.storeCommentLinkCandidates(saved.id, postId, ["https://u.jd.com/abc"]);
  // 未配置任何联盟平台：转链零请求，行保持未转链的候选状态
  const savedEnv = {
    jd: process.env.JD_UNION_ENABLED,
    pdd: process.env.PDD_UNION_ENABLED,
    tb: process.env.TB_UNION_ENABLED,
  };
  delete process.env.JD_UNION_ENABLED;
  delete process.env.PDD_UNION_ENABLED;
  delete process.env.TB_UNION_ENABLED;
  let converted = 0;
  try {
    converted = await store.convertPendingCommentLinks({ postId, commentIds: [saved.id] });
  } finally {
    if (savedEnv.jd === undefined) delete process.env.JD_UNION_ENABLED;
    else process.env.JD_UNION_ENABLED = savedEnv.jd;
    if (savedEnv.pdd === undefined) delete process.env.PDD_UNION_ENABLED;
    else process.env.PDD_UNION_ENABLED = savedEnv.pdd;
    if (savedEnv.tb === undefined) delete process.env.TB_UNION_ENABLED;
    else process.env.TB_UNION_ENABLED = savedEnv.tb;
  }
  assert.equal(converted, 0);
  const linkRows = await db.all<{ raw_url: string; target_url: string; provider: string }>(
    "SELECT raw_url, target_url, provider FROM comment_links WHERE comment_id = ? AND slot = 0",
    [saved.id]
  );
  assert.equal(linkRows.length, 1);
  assert.equal(linkRows[0]?.raw_url, "https://u.jd.com/abc");
  assert.equal(linkRows[0]?.target_url, "");
  assert.equal(linkRows[0]?.provider, "");

  // 不污染帖子主 CTA / post_links / posts.monetizable 触发器
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [postId]),
    0
  );
  const mono = await db.one<{ monetizable: number }>("SELECT monetizable FROM posts WHERE id = ?", [
    postId,
  ]);
  assert.equal(mono?.monetizable, 0, "评论链接不得把帖子标成可结算");

  const comments = await queries.getComments(postId);
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.links?.length, 1);
  assert.equal(comments[0]?.links?.[0]?.slot, 0);
  assert.equal(comments[0]?.links?.[0]?.raw_url, "https://u.jd.com/abc");

  await queries.deleteComment(saved.id);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM comment_links WHERE comment_id = ?", [saved.id]),
    0
  );
});

test("评论链接：deletePost 连带清理 comment_links，不留孤儿行", async () => {
  await freshDb();
  const postId = await seedPost({ title: "删除帖清理评论链接" });
  const saved = await queries.addCommentIfNotRecentWithId(postId, "乙", "链接 [链接]", 10);
  assert.equal(saved.ok, true);
  const store = await import("../src/lib/comment-link-store.ts");
  await store.storeCommentLinkCandidates(saved.id, postId, ["https://item.jd.com/1.html"]);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM comment_links WHERE post_id = ?", [postId]),
    1
  );
  await queries.deletePost(postId);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM comment_links WHERE post_id = ?", [postId]),
    0
  );
});

test("上游评论落库：saveUpstreamComments 按槽位写 comment_links，空槽留空不漂移且不写 post_links", async () => {
  await freshDb();
  const postId = await seedPost({ title: "上游评论链接落库" });
  const { saveUpstreamComments } = await import("../src/lib/upstream-comments.ts");
  const savedEnv = {
    jd: process.env.JD_UNION_ENABLED,
    pdd: process.env.PDD_UNION_ENABLED,
    tb: process.env.TB_UNION_ENABLED,
  };
  delete process.env.JD_UNION_ENABLED;
  delete process.env.PDD_UNION_ENABLED;
  delete process.env.TB_UNION_ENABLED;
  try {
    const list = [
      {
        author: "甲",
        createdAt: "2026-12-23 10:00:00",
        content: "先 [链接] 再 [链接]",
        quote: "",
        sourceId: "fp-up-1",
        links: ["", "https://p.pinduoduo.com/b"],
      },
    ];
    assert.equal(await saveUpstreamComments(postId, "ixbk", list), 1);
    assert.equal(await saveUpstreamComments(postId, "ixbk", list), 0, "同指纹二次入库应跳过");
    const rows = await db.all<{
      slot: number;
      raw_url: string;
      provider: string;
      target_url: string;
    }>(
      "SELECT slot, raw_url, provider, target_url FROM comment_links WHERE post_id = ? ORDER BY slot ASC",
      [postId]
    );
    assert.deepEqual(rows, [
      { slot: 1, raw_url: "https://p.pinduoduo.com/b", provider: "", target_url: "" },
    ]);
    assert.equal(
      await countRows("SELECT COUNT(*) AS c FROM comments WHERE post_id = ?", [postId]),
      1
    );
    assert.equal(
      await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [postId]),
      0
    );
    const mono = await db.one<{ monetizable: number }>(
      "SELECT monetizable FROM posts WHERE id = ?",
      [postId]
    );
    assert.equal(mono?.monetizable, 0);
  } finally {
    if (savedEnv.jd === undefined) delete process.env.JD_UNION_ENABLED;
    else process.env.JD_UNION_ENABLED = savedEnv.jd;
    if (savedEnv.pdd === undefined) delete process.env.PDD_UNION_ENABLED;
    else process.env.PDD_UNION_ENABLED = savedEnv.pdd;
    if (savedEnv.tb === undefined) delete process.env.TB_UNION_ENABLED;
    else process.env.TB_UNION_ENABLED = savedEnv.tb;
  }
});

test("账号删除：deleteUserAccount 一并清理 user_oauth 绑定，不遗留指向已删用户的陈旧绑定", async () => {
  await freshDb();
  const email = "oauth-delete-cleanup@example.test";
  const userId = await queries.createUser(email, "OAuth 删除测试");
  assert.ok(userId > 0, "应创建测试用户");
  assert.equal(await queries.createOAuthBinding(userId, "qq", "oauth-delete-uid"), true);
  assert.equal(
    (await queries.findOAuthBinding("qq", "oauth-delete-uid"))?.user_id,
    userId,
    "删除前绑定应指向该用户"
  );

  const counts = await queries.deleteUserAccount(userId, email, {
    audit: {
      userId,
      email,
      operation: "delete",
      requestId: "test-oauth-delete-cleanup",
      channel: "web",
      detail: {},
    },
  });
  assert.equal(counts?.users, 1);
  assert.equal(counts?.oauthBindings, 1);
  assert.equal(
    (await queries.findOAuthBinding("qq", "oauth-delete-uid")) ?? null,
    null,
    "删除账号后不应残留 OAuth 绑定"
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id = ?", [userId]),
    0
  );
});

test("验证码：E2E_PLAIN_LOGIN_CODES=1 时写 e2e 专用明文镜像表，login_codes 仍是摘要", async () => {
  await freshDb();
  const email = `e2e-plain-on-${Date.now()}@example.com`;
  process.env.E2E_PLAIN_LOGIN_CODES = "1";
  try {
    await queries.saveLoginCode(email, "654321", 10, "reset");

    const plain = await db.one<{ code: string; purpose: string }>(
      "SELECT code, purpose FROM login_codes_e2e_plain WHERE email = ? ORDER BY rowid DESC LIMIT 1",
      [email]
    );
    assert.ok(plain, "开启开关后镜像表应写入明文码行");
    assert.equal(plain.code, "654321", "镜像表存 6 位明文码，供 e2e spec 直接读取");
    assert.equal(plain.purpose, "reset", "镜像表应带 purpose 列");

    const row = await db.one<{ code: string }>("SELECT code FROM login_codes WHERE email = ?", [
      email,
    ]);
    assert.ok(row, "主表仍应写入摘要行");
    assert.notEqual(row.code, "654321", "主表 code 列不能存明文");
    assert.match(row.code, /^[0-9a-f]{64}$/, "主表 code 列仍是 64 位 hex 的 HMAC-SHA256 摘要");
  } finally {
    delete process.env.E2E_PLAIN_LOGIN_CODES;
  }
});

test("验证码：未设置 E2E_PLAIN_LOGIN_CODES 时不建镜像表、不写明文行", async () => {
  await freshDb();
  delete process.env.E2E_PLAIN_LOGIN_CODES;
  const email = `e2e-plain-off-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "777777");

  const table = await db.one<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'login_codes_e2e_plain'"
  );
  assert.equal(table, undefined, "生产/默认环境不应懒建明文镜像表");

  const row = await db.one<{ code: string }>("SELECT code FROM login_codes WHERE email = ?", [
    email,
  ]);
  assert.ok(row);
  assert.notEqual(row.code, "777777", "主表仍存摘要，明文不落库");
});
