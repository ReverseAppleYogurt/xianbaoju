/**
 * 用户足迹回归：复用 read_marks 记录「最近浏览」，登录用户按时间倒序查看已发布帖子。
 * 临时库隔离，不碰真实 data/zhxb.db。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { decodeCursor, encodeCursor } from "../src/lib/footprint-cursor.ts";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const root = process.cwd();
const TMP_DIR = path.join(os.tmpdir(), `zhxb-footprints-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
let db: DbModule;
let queries: QueriesModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  delete process.env.DB_PATH;
});

async function seed() {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${DB_FILE}${suffix}`, { force: true });
  await db.getStore();
  const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id LIMIT 1");
  const channelId = Number(channel?.id ?? 1);
  const now = "2020-01-01 00:00:00";

  await db.run(
    `INSERT INTO users (id,email,nickname,role,created_at)
     VALUES (42,'fp@example.com','访客','user',?),(43,'other@example.com','别人','user',?)`,
    [now, now]
  );
  await db.run(
    `INSERT INTO posts (id,channel_id,title,content,status,published_at,created_at)
     VALUES (1,?,'足迹甲','body','published',?,?),
            (2,?,'足迹乙','body','published',?,?),
            (3,?,'草稿丙','body','draft',?,?)`,
    [channelId, now, now, channelId, now, now, channelId, now, now]
  );
  await db.run(
    `INSERT INTO read_marks (user_id,post_id,created_at) VALUES
       (42,1,'2020-01-02 00:00:00'),
       (42,2,'2020-01-03 00:00:00'),
       (42,3,'2020-01-04 00:00:00'),
       (43,1,'2020-01-05 00:00:00')`
  );
}

test("足迹列表按最近浏览倒序，只含自己的已发布帖子，遵守 limit", async () => {
  await seed();

  const items = await queries.listFootprints(42);
  assert.deepEqual(
    items.map((p) => p.id),
    [2, 1]
  );
  assert.equal(items[0].viewed_at, "2020-01-03 00:00:00");
  assert.equal(items[0].title, "足迹乙");
  assert.equal(items[0].comment_count, 0);

  assert.deepEqual(
    (await queries.listFootprints(43)).map((p) => p.id),
    [1]
  );
  assert.deepEqual(await queries.listFootprints(999), []);
  assert.deepEqual(
    (await queries.listFootprints(42, 1)).map((p) => p.id),
    [2]
  );
});

test("重开帖子只刷新自己的浏览时间，不重复插行、不影响别人", async () => {
  await seed();

  await queries.markRead(42, 1);
  const rows = await db.all<{ post_id: number; created_at: string }>(
    `SELECT post_id, created_at FROM read_marks WHERE user_id = 42 ORDER BY post_id`
  );
  assert.deepEqual(
    rows.map((r) => r.post_id),
    [1, 2, 3]
  );
  assert.ok(
    rows[0].created_at > "2020-01-02 00:00:00",
    "重开后应把时间刷到最近一次，而不是保留首次点击时间"
  );
  assert.equal(
    (
      await db.one<{ created_at: string }>(
        `SELECT created_at FROM read_marks WHERE user_id = 43 AND post_id = 1`
      )
    )?.created_at,
    "2020-01-05 00:00:00"
  );
  assert.deepEqual(
    (await queries.listFootprints(42)).map((p) => p.id),
    [1, 2]
  );
});

test("游标编解码只接受合法 (时间, id) 二元组", () => {
  const raw = encodeCursor({ createdAt: "2020-01-03 00:00:00", postId: 2 });
  assert.deepEqual(decodeCursor(raw), { createdAt: "2020-01-03 00:00:00", postId: 2 });

  assert.equal(decodeCursor("!!!not-base64!!!"), null);
  assert.equal(decodeCursor(`${raw}%`), null);
  assert.equal(decodeCursor(Buffer.from("2020-01-03T00:00:00Z|2").toString("base64url")), null);
  assert.equal(decodeCursor(Buffer.from("2020-01-03 00:00:00|0").toString("base64url")), null);
  assert.equal(decodeCursor(Buffer.from("2020-01-03 00:00:00|2|x").toString("base64url")), null);
  assert.equal(decodeCursor([raw, raw]), null);
  assert.equal(decodeCursor(undefined), null);
  assert.throws(() => encodeCursor({ createdAt: "2020-01-03", postId: 2 }));
});

test("游标分页按 (时间, id) 严格向后翻，不重不漏", async () => {
  await seed();

  const first = await queries.listFootprints(42, 1);
  assert.deepEqual(
    first.map((p) => p.id),
    [2]
  );
  const afterFirst = decodeCursor(
    encodeCursor({ createdAt: first[0].viewed_at, postId: first[0].id })
  );
  assert.ok(afterFirst);
  const second = await queries.listFootprints(42, 1, afterFirst ?? undefined);
  assert.deepEqual(
    second.map((p) => p.id),
    [1]
  );
  const afterSecond = decodeCursor(
    encodeCursor({ createdAt: second[0].viewed_at, postId: second[0].id })
  );
  assert.ok(afterSecond);
  assert.deepEqual(await queries.listFootprints(42, 1, afterSecond ?? undefined), []);

  // 同一秒浏览的平局必须由 post_id 倒序打破，否则翻页会漏掉其中一条
  const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id LIMIT 1");
  const now = "2019-01-01 00:00:00";
  await db.run(
    `INSERT INTO posts (id,channel_id,title,content,status,published_at,created_at)
     VALUES (4,?,'足迹丁','body','published',?,?),(5,?,'足迹戊','body','published',?,?)`,
    [channel?.id ?? 1, now, now, channel?.id ?? 1, now, now]
  );
  await db.run(`INSERT INTO read_marks (user_id,post_id,created_at) VALUES (42,4,?),(42,5,?)`, [
    now,
    now,
  ]);
  assert.deepEqual(
    (await queries.listFootprints(42)).map((p) => p.id),
    [2, 1, 5, 4]
  );
  assert.deepEqual(
    (await queries.listFootprints(42, 200, { createdAt: now, postId: 5 })).map((p) => p.id),
    [4]
  );
  assert.deepEqual(await queries.listFootprints(42, 200, { createdAt: now, postId: 4 }), []);
});

test("页面与入口按登录态收口，且足迹路由已登记 PV 白名单", () => {
  const detail = fs.readFileSync(path.join(root, "src/app/(site)/p/[id]/page.tsx"), "utf8");
  assert.match(
    detail,
    /const user = await currentUser\(\);[\s\S]*if \(user\) \{[\s\S]*markRead\(user\.id, post\.id\)/,
    "详情页必须只对登录用户写足迹"
  );

  const page = fs.readFileSync(path.join(root, "src/app/(site)/footprints/page.tsx"), "utf8");
  assert.match(page, /robots: \{ index: false \}/);
  assert.match(page, /redirect\("\/login\?next=\/footprints"\)/);
  assert.match(page, /listFootprints\(user\.id,/);
  assert.match(page, /searchParams: Promise<\{ cursor\?: string \| string\[\] \}>/);
  assert.match(page, /listFootprints\(user\.id, FOOTPRINT_PAGE_SIZE, cursor \?\? undefined\)/);
  assert.match(page, /if \(params\.cursor !== undefined && !cursor\) redirect\("\/footprints"\)/);
  assert.match(page, /cursor=\$\{encodeURIComponent\(nextCursor\)\}/);

  const masthead = fs.readFileSync(path.join(root, "src/components/masthead.tsx"), "utf8");
  assert.match(masthead, /\{user \? \([\s\S]*href="\/footprints"[\s\S]*\) : null\}/);

  const stat = fs.readFileSync(path.join(root, "src/lib/stat-collect.ts"), "utf8");
  assert.match(stat, /"\/footprints"/);
});
