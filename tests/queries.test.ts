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

import { invalidateReadCache } from "../src/lib/cache.ts";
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
    await db.run(`INSERT INTO link_clicks (post_id, link_id, created_at) VALUES (?, ?, ?)`, [
      id,
      linkId,
      stampMinutesAgo(1),
    ]);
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
