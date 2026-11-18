/**
 * 采集层回归：proxy 的 PV 采集过滤规则 + trackClick 追加统计事件后原有 3 处写入不回归。
 * 与 queries.test.ts 同款临时库隔离，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type CollectModule = typeof import("../src/lib/stat-collect.ts");
type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-stat-collect-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let collect: CollectModule;
let db: DbModule;
let queries: QueriesModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ["DB_PATH", "SEED_DEMO", "STAT_VISITOR_SALT", "TZ_OFFSET"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  process.env.STAT_VISITOR_SALT = "test-collect-salt";
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  collect = await import("../src/lib/stat-collect.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("shouldCollectPv：只采 GET/HEAD 的页面路由", () => {
  for (const pathname of ["/", "/p/123", "/c/deals", "/huodong", "/about"]) {
    assert.equal(collect.shouldCollectPv(pathname, "GET"), true, pathname);
    assert.equal(collect.shouldCollectPv(pathname, "HEAD"), true, pathname);
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal(collect.shouldCollectPv("/", method), false, method);
  }
});

test("shouldCollectPv：排除接口 / 后台 / 转链 / 静态资源", () => {
  for (const pathname of [
    "/api",
    "/api/health",
    "/admin",
    "/admin/analytics",
    "/go",
    "/go/12",
    "/_next/static/chunk.js",
    "/favicon.ico",
    "/icon.svg",
    "/a.png",
    "/b.JS",
    "/sitemap.xml",
    "/manifest.webmanifest",
    "/x.map",
  ]) {
    assert.equal(collect.shouldCollectPv(pathname, "GET"), false, pathname);
  }
});

test("trackClick：原有 3 处写入不变，且追加一条统计事件", async () => {
  if (db) await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  // ensureDefaults 会写入内置频道，不能硬编码 id=1；用自增 id 避开冲突
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES ('test-deals', '测试优惠', '[优惠]', '#f00')`
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'stat-collect test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url) VALUES (?, 'https://a.test', 'https://a.test')`,
    [postId]
  );

  await queries.trackClick(linkId, postId, {
    channelSlug: "deals",
    path: `/go/${linkId}`,
    referer: "https://www.baidu.com/s?wd=x&token=SECRET",
    url: new URL("https://xianbaoju.com/go/7"),
    ip: "203.0.113.9",
    ua: "test-agent",
  });

  const click = await db.one<{ clicks: number; pv: number }>(
    `SELECT l.clicks, p.pv FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [linkId, postId]
  );
  assert.equal(click?.clicks, 1);
  assert.equal(click?.pv, 1);
  const detail = await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM link_clicks");
  assert.equal(Number(detail?.c), 1);
  const event = await db.one<{
    kind: string;
    channel_slug: string;
    source_type: string;
    source: string;
    target_id: number;
  }>("SELECT kind, channel_slug, source_type, source, target_id FROM stat_events LIMIT 1");
  assert.equal(event?.kind, "click");
  assert.equal(event?.channel_slug, "deals");
  assert.equal(Number(event?.target_id), postId);
  assert.equal(event?.source_type, "search");
  assert.equal(event?.source, "www.baidu.com");
  assert.ok(!JSON.stringify(event).includes("SECRET"));
});
