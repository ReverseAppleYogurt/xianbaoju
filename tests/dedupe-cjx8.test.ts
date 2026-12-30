/**
 * cjx8 优先去重回归测试：重复内容只保留 cjx8.com 官方接口来源。
 *
 * 与 ingest.test.ts 同样使用独立临时库与 loader 钩子，全程不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import {
  findCjx8DuplicateMatches,
  isCjx8SourceUrl,
  isDeletableNonCjx8Duplicate,
} from "../src/lib/dedupe-cjx8.ts";

type DbModule = typeof import("../src/lib/db.ts");
type IngestModule = typeof import("../src/lib/ingest.ts");

register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-cjx8-dedupe-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let ingest: IngestModule;
let channelId = 0;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.AI_API_KEY;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  ingest = await import("../src/lib/ingest.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0);
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

function runSource(
  sourceName: string,
  sourceUrl: string,
  items: Parameters<IngestModule["ingestItems"]>[0]["items"]
) {
  return ingest.ingestItems({
    sourceId: sourceUrl.includes("cjx8.com") ? 900_002 : 900_001,
    sourceName,
    sourceUrl,
    channelId,
    items,
    push: false,
  });
}

test("cjx8 来源判据：只认锚定的 cjx8.com/post/<纯数字>", () => {
  assert.equal(isCjx8SourceUrl("https://cjx8.com/post/2307966"), true);
  assert.equal(isCjx8SourceUrl("http://www.cjx8.com/post/2307966?from=x"), true);
  assert.equal(isCjx8SourceUrl("https://cjx8.com.evil.com/post/2307966"), false);
  assert.equal(isCjx8SourceUrl("https://cjx8.com/post/abc"), false);
  assert.equal(isCjx8SourceUrl("https://example.com/feed"), false);
});

test("cjx8 高置信判据：沿用 0.82 / 价格差 <=15% / 数字集合交叉", () => {
  const pool = [
    { id: 1, title: "京东抽纸24包 券后29.9元", price: 29.9, source_url: "https://cjx8.com/post/1" },
    { id: 2, title: "京东抽纸24包 券后19.9元", price: 19.9, source_url: "https://cjx8.com/post/2" },
  ];
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后29.9元", price: 29.9 }, pool).length,
    1
  );
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后19.9元", price: 19.9 }, pool)[0]?.id,
    2
  );
  // 价格差 >15% 属同款不同价，不判重
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后9.9元", price: 9.9 }, pool).length,
    0
  );
});

test("cjx8 删除豁免：cjx8 自身、置顶/广告/非 published/手建帖均不可删", () => {
  const base = {
    id: 1,
    title: "测试标题",
    source_url: "https://example.com/p/1",
    source_name: "线报酷 · 最新线报",
    status: "published",
    is_pinned: 0,
    is_ad: 0,
  };
  assert.equal(isDeletableNonCjx8Duplicate(base), true);
  assert.equal(
    isDeletableNonCjx8Duplicate({ ...base, source_url: "https://cjx8.com/post/1" }),
    false
  );
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, is_pinned: 1 }), false);
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, is_ad: 1 }), false);
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, status: "trash" }), false);
  assert.equal(
    isDeletableNonCjx8Duplicate({ ...base, source_name: "线报局", source_url: "" }),
    false
  );
});

test("入库：cjx8 命中非 cjx8 旧帖时替换旧帖并写指纹黑名单", async () => {
  await freshDb();
  const title = "美丽雅一次性食品保鲜袋25×17cm500只 10.9元";
  const first = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/1", price: 10.9 },
  ]);
  assert.equal(first.added, 1);
  const oldFp = String(
    (await db.one<{ fingerprint: string }>("SELECT fingerprint FROM posts LIMIT 1"))?.fingerprint ??
      ""
  );
  assert.ok(oldFp);

  const second = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2307966", price: 10.9 },
  ]);
  assert.equal(second.added, 1, "cjx8 条目应入库");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string; fingerprint: string }>(
    "SELECT source_url, fingerprint FROM posts"
  );
  assert.equal(kept?.source_url, "https://cjx8.com/post/2307966");
  assert.notEqual(kept?.fingerprint, oldFp);
  assert.equal(
    await countRows(
      "SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ? AND reason = 'cjx8-dedupe'",
      [oldFp]
    ),
    1,
    "被替换旧帖的 fingerprint 必须进黑名单（原因 cjx8-dedupe），防删-采-删"
  );

  // 原非 cjx8 源再次返回同一条，不得灌回
  const third = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/1", price: 10.9 },
  ]);
  assert.equal(third.added, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
});

test("入库：非 cjx8 命中已有 cjx8 帖子时跳过，cjx8 保留", async () => {
  await freshDb();
  const title = "三只松鼠六味蛋黄酥600g12枚 14.9元";
  const first = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2307967", price: 14.9 },
  ]);
  assert.equal(first.added, 1);

  const second = await runSource("线报酷 · 微博线报", "https://example.com/feed", [
    { title, url: "https://example.com/weibo/1", price: 14.9 },
  ]);
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string }>("SELECT source_url FROM posts");
  assert.equal(kept?.source_url, "https://cjx8.com/post/2307967");
});

test("入库：价格差 >15% 的同款不被 cjx8 优先规则误删", async () => {
  await freshDb();
  const title = "京东抽纸24包 券后29.9元";
  await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/2", price: 29.9 },
  ]);
  const second = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title: "京东抽纸24包 券后9.9元", url: "https://cjx8.com/post/2307968", price: 9.9 },
  ]);
  assert.equal(second.added, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
});
