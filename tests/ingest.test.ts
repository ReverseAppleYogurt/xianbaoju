/**
 * 入库流水线（ingest.ts）回归测试。
 *
 * 每个用例都跑在**独立的临时库**上：DB_PATH 在 import db.ts 之前指向 os.tmpdir()，
 * 用例开始时删库文件 + 丢掉进程内 store 缓存（globalThis.__zhxb），绝不碰 data/zhxb.db。
 * 全程不联网：push: false + 清掉 AI_API_KEY（标题走规则版 rewriteTitle）。
 */
import test, { after, before, mock } from "node:test";
import assert from "node:assert/strict";
import dnsPromises from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { assertPublicUrlDeep } from "../src/lib/ssrf.ts";
import { similarity } from "../src/lib/dedupe.ts";
import { parseStamp, stamp } from "../src/lib/format.ts";
import { invalidateReadCache } from "../src/lib/cache.ts";
import type { RawItem } from "../src/lib/fetchers.ts";

type DbModule = typeof import("../src/lib/db.ts");
type IngestModule = typeof import("../src/lib/ingest.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-ingest-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let ingest: IngestModule;
let queries: QueriesModule;
let channelId = 0;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  // CI 可能全局导出 SEED_DEMO=1（冒烟用），测试库必须保持干净
  delete process.env.SEED_DEMO;
  // 有 key 会走 LLM 改写标题（联网 + 标题不可预测），测试只要规则版
  delete process.env.AI_API_KEY;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  ingest = await import("../src/lib/ingest.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  // better-sqlite3 持有真实文件句柄（WAL 下还有 -wal/-shm），必须显式关连接，
  // 否则 Windows 上删临时目录会 EBUSY（sql.js 是内存库，所以迁移前没有这个问题）
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 每个用例一个全新的空库（相当于一次冷启动） */
async function freshDb(): Promise<void> {
  await db.closeStore();
  fs.rmSync(DB_FILE, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-wal`, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-shm`, { force: true, maxRetries: 10, retryDelay: 50 });
  invalidateReadCache();
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0, "新库不应带演示数据");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

/** 采集侧的一批原始条目走完整入库流水线（不推送、不联网） */
function ingestBatch(items: RawItem[]) {
  return ingest.ingestItems({
    sourceId: 900_001,
    sourceName: "测试源 · 入库",
    sourceUrl: "https://example.com/feed",
    channelId,
    items,
    push: false,
  });
}

async function onlyPublishedAt(): Promise<string> {
  const row = await db.one<{ published_at: string }>("SELECT published_at FROM posts LIMIT 1");
  return String(row?.published_at ?? "");
}

/**
 * 临时清空 cjx8 详情页回访相关的两个 env，结束后原样恢复。
 * 防止本机误设 CJX8_COMMENT_SYNC=1 时用例真发请求，也防止 delete 泄漏到后续用例。
 */
async function withoutCjx8FetchEnv<T>(fn: () => Promise<T>): Promise<T> {
  const savedSync = process.env.CJX8_COMMENT_SYNC;
  const savedDisabled = process.env.CJX8_DETAIL_FETCH_DISABLED;
  delete process.env.CJX8_COMMENT_SYNC;
  delete process.env.CJX8_DETAIL_FETCH_DISABLED;
  try {
    return await fn();
  } finally {
    if (savedSync === undefined) delete process.env.CJX8_COMMENT_SYNC;
    else process.env.CJX8_COMMENT_SYNC = savedSync;
    if (savedDisabled === undefined) delete process.env.CJX8_DETAIL_FETCH_DISABLED;
    else process.env.CJX8_DETAIL_FETCH_DISABLED = savedDisabled;
  }
}

test("入库：同一 URL 重复 ingest 只落一条（指纹去重）", async () => {
  await freshDb();
  const items: RawItem[] = [
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/abc", platform: "京东" },
  ];

  const first = await ingestBatch(items);
  assert.equal(first.added, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.ids.length, 1);

  const second = await ingestBatch(items);
  assert.equal(second.added, 0, "同源同 URL 不应重复入库");
  assert.equal(second.skipped, 1);
  assert.deepEqual(second.ids, []);

  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 1);
});

test("入库：标题高度相似但价格不同的两条都入库（B12 同款更好价）", async () => {
  await freshDb();
  const worse = "29.9元 维达抽纸整箱装实惠装家庭装";
  const better = "19.9元 维达抽纸整箱装实惠装家庭装";
  // 前置条件：这两条确实相似度 > 0.82，否则用例没测到「相似但不判重」这个点
  assert.ok(similarity(worse, better) > 0.82, `相似度应 >0.82，实际 ${similarity(worse, better)}`);

  const batch = await ingestBatch([
    { title: worse, url: "https://u.jd.com/a1", platform: "京东" },
    { title: better, url: "https://u.jd.com/a2", platform: "京东" },
  ]);

  assert.equal(batch.added, 2, "同款更好价不能被相似度误杀");
  assert.equal(batch.skipped, 0);
  const prices = await db.all<{ price: number | null }>("SELECT price FROM posts ORDER BY id ASC");
  assert.deepEqual(
    prices.map((row) => Number(row.price)),
    [29.9, 19.9]
  );
});

test("入库：来源给的未来发布时间不采用，回落到抓取时间", async () => {
  await freshDb();
  const future = "2099-01-01 00:00:00";
  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/f1", publishedAt: future },
  ]);
  assert.equal(batch.added, 1);

  const stored = await onlyPublishedAt();
  assert.notEqual(stored, future, "未来时间不能原样入库，否则帖子永远钉在列表顶部");
  assert.ok(
    Math.abs(parseStamp(stored).getTime() - Date.now()) < 120_000,
    `应回落到当前时间，实际 ${stored}`
  );
});

test("入库：非法日期（2026-02-31）不会被写成 published_at", async () => {
  await freshDb();
  const illegal = "2026-02-31 10:00:00";
  assert.ok(Number.isNaN(parseStamp(illegal).getTime()), "前置条件：02-31 应被判为非法日期");

  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/d1", publishedAt: illegal },
  ]);
  assert.equal(batch.added, 1);

  const stored = await onlyPublishedAt();
  assert.notEqual(stored, illegal);
  assert.ok(Number.isFinite(parseStamp(stored).getTime()), `入库时间必须可解析，实际 ${stored}`);
  assert.equal(stored.slice(0, 10), stamp().slice(0, 10), "应回落到今天");
});

test("入库：posts/post_links 行数与来源运行记录一致", async () => {
  await freshDb();
  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/e1", platform: "京东" },
    { title: "拼多多金煌芒5斤 19.9元", url: "https://evil.example.org/x", platform: "拼多多" },
  ]);
  assert.equal(batch.added, 2);
  assert.equal(batch.skipped, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  // 非白名单链接不落 post_links：宁可没有直达按钮，也不放假链接
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 1);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [batch.ids[0]]),
    1
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [batch.ids[1]]),
    0
  );

  const sourceId = await db.insert(
    `INSERT INTO sources (name, type, channel_id, url, config, platform, interval_min, is_active)
     VALUES (?, 'html', ?, '', '{}', '', 30, 1)`,
    ["测试源 · 运行记录", channelId]
  );
  await queries.recordSourceRun({
    sourceId,
    startedAt: stamp(),
    finishedAt: stamp(),
    fetched: batch.added + batch.skipped,
    added: batch.added,
    skipped: batch.skipped,
    error: "",
    ok: true,
  });

  const run = await db.one<{ added: number; skipped: number; fetched: number }>(
    "SELECT added, skipped, fetched FROM source_runs WHERE source_id = ?",
    [sourceId]
  );
  assert.equal(Number(run?.added), 2, "source_runs 必须如实记录 added");
  assert.equal(Number(run?.skipped), 0);
  assert.equal(Number(run?.fetched), 2);

  const source = await db.one<{ total_runs: number; ok_runs: number; last_run_at: string }>(
    "SELECT total_runs, ok_runs, last_run_at FROM sources WHERE id = ?",
    [sourceId]
  );
  assert.equal(Number(source?.total_runs), 1);
  assert.equal(Number(source?.ok_runs), 1);
  assert.ok(String(source?.last_run_at).length > 0, "应回写最近运行时间");
});

test("入库：未知图床的 https 证据图不再被采集/展示链路丢弃", async () => {
  await freshDb();
  const image = "https://new-cdn.example.com/proof/1.jpg";
  const batch = await ingestBatch([
    {
      title: "新图床证据图 到手19.9元",
      url: "https://example.com/p/new-cdn",
      images: [image],
    },
  ]);
  assert.equal(batch.added, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_images"), 1);

  const post = await queries.getPost(batch.ids[0]);
  assert.deepEqual(
    post?.images.map((img) => img.url),
    [image]
  );
});

test("SSRF：302 到 DNS rebinding 域名必须被逐跳拦下", async () => {
  const savedAllow = process.env.ALLOW_PRIVATE_SOURCES;
  delete process.env.ALLOW_PRIVATE_SOURCES;
  const lookup = mock.method(dnsPromises, "lookup", ((host: string) =>
    Promise.resolve([
      { address: host.startsWith("rebind") ? "127.0.0.1" : "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  try {
    // 先确认 mock 生效：字面公网域名解析到 127.0.0.1 时 deep 校验会拒绝
    await assert.rejects(assertPublicUrlDeep("http://rebind.example.test/x"), /域名解析到内网地址/);
    const { fetchText } = await import("../src/lib/fetchers.ts");
    const calls: { url: string; redirect?: RequestRedirect }[] = [];
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      return new Response(null, {
        status: 302,
        headers: { location: "http://rebind.example.test/admin" },
      });
    }) as typeof fetch;
    // 入口解析到公网 IP，只有重定向目标会触发 DNS 复查；浅校验会放它过去
    await assert.rejects(fetchText("https://safe.example.test/start", stub), /域名解析到内网地址/);
    assert.equal(calls.length, 1, "拦下重定向后不能再向内网发第二次请求");
    assert.equal(calls[0]?.redirect, "manual", "必须关闭 fetch 的自动跟随重定向");
  } finally {
    lookup.mock.restore();
    if (savedAllow === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = savedAllow;
  }
});

test("落地链接：正文商品实链优先，上游短链与聚合站一律不选", async () => {
  const { pickShopLink } = await import("../src/lib/shop-link.ts");
  // 京东商品直链：可落 target，且 utm 归因参数被剔掉
  assert.equal(
    pickShopLink("好价 https://item.jd.com/100012043978.html?utm_source=x&spm=y 速冲"),
    "https://item.jd.com/100012043978.html"
  );
  // 京东活动页（pro.m）同样可落
  assert.equal(
    pickShopLink("https://pro.m.jd.com/mall/active/2xgcc7tN17DxZvKs7XQchcootw4h/index.html"),
    "https://pro.m.jd.com/mall/active/2xgcc7tN17DxZvKs7XQchcootw4h/index.html"
  );
  // 上游联盟短链：落成 target 等于替上游挣钱 → 必须放弃
  assert.equal(pickShopLink("https://u.jd.com/oDKCAS0 快抢"), null);
  assert.equal(pickShopLink("https://3.cn/abc-def"), null);
  // 聚合站/资讯站不是商品页
  assert.equal(pickShopLink("https://www.cjx8.com/post/123"), null);
  // 拼多多 / 淘宝可识别
  assert.ok(pickShopLink("https://mobile.yangkeduo.com/goods.html?goods_id=123456789"));
  assert.ok(pickShopLink("https://item.taobao.com/item.htm?id=123456789"));
  // 淘宝客 / 多多进宝自己的推广链同样不能当商品页：落成 target 等于替上游挣钱
  assert.equal(pickShopLink("https://s.click.taobao.com/t?e=abcdef"), null);
  assert.equal(pickShopLink("https://uland.taobao.com/coupon/edetail?e=1"), null);
  assert.equal(pickShopLink("https://m.tb.cn/h.abc123"), null);
  assert.equal(pickShopLink("https://p.pinduoduo.com/abcd1234"), null);
  // 链接后紧跟汉字（微博常见）：不能把「今天10点开抢」吞进 URL
  assert.equal(
    pickShopLink("https://item.jd.com/100012043978.html今天10点开抢"),
    "https://item.jd.com/100012043978.html"
  );
  // 顺序按正文出现先后：先出现的淘宝商品不能被后面的京东链抢走
  assert.equal(
    pickShopLink(
      "淘宝 https://item.taobao.com/item.htm?id=123456789 京东 https://item.jd.com/100012043978.html"
    ),
    "https://item.taobao.com/item.htm?id=123456789"
  );
  // 把 jd 链接当查询参数的钓鱼 URL：内层链不能被选为按钮目标
  assert.equal(
    pickShopLink("https://evil.example.org/x?u=https://item.jd.com/100012043978.html"),
    null
  );
});

test("按钮文案：以落地页域名为准，聚合站标原文、电商站标平台", async () => {
  const { linkLabel } = await import("../src/lib/shop-link.ts");
  // 微博帖子贴了京东商品：文案必须是京东，不能是「微博直达链接」
  assert.equal(linkLabel("微博", "https://item.jd.com/1.html"), "京东直达链接");
  // 上游短链不是商品页：/go 会拦回详情页，文案不能写成「京东直达链接」
  assert.equal(linkLabel("", "https://u.jd.com/ours123"), "查看原文详情");
  assert.equal(linkLabel("京东", "https://m.tb.cn/h.abc123"), "查看原文详情");
  assert.equal(linkLabel("京东", "https://www.cjx8.com/post/123"), "查看原文详情");
  assert.equal(linkLabel("京东", "https://news.ixbk.net/x"), "查看原文详情");
  assert.equal(linkLabel("京东", "https://m.weibo.com/1/abc"), "查看微博原文");
  assert.equal(linkLabel("拼多多", "https://mobile.yangkeduo.com/goods.html"), "拼多多直达链接");
});

test("入库：正文里的商品页优先落库，按钮不再指向上游聚合站", async () => {
  await freshDb();
  const batch = await withoutCjx8FetchEnv(() =>
    ingestBatch([
      {
        title: "京东 婴儿湿巾80抽 到手9.9元",
        url: "https://www.cjx8.com/post/999",
        platform: "京东",
        description: "下单链接 https://item.jd.com/100012043978.html?utm_source=x&spm=y 速抢",
      },
    ])
  );
  assert.equal(batch.added, 1);
  const row = await db.one<{ raw_url: string; target_url: string; label: string }>(
    "SELECT raw_url, target_url, label FROM post_links WHERE post_id = ?",
    [batch.ids[0]]
  );
  // target 必须是商品页（带 utm/spm 也已被剔除），不是 cjx8 的线报详情页
  assert.equal(row?.target_url, "https://item.jd.com/100012043978.html");
  // raw_url 与 target 一致，转链成功后才能原地 UPDATE 而不是再插一行
  assert.equal(row?.raw_url, "https://item.jd.com/100012043978.html");
  assert.equal(row?.label, "京东直达链接");
});

test("入库：cjx8 详情页评论回访默认关闭，不违反官方「只走 openapi」要求", async () => {
  await freshDb();
  // 硬闸：mock 全局 fetch，断言入库流程对 /post/<id> 的请求数为 0（不只是查库里有没有评论）
  const savedFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested.push(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    );
    return new Response("", { status: 200 });
  }) as typeof fetch;
  let batch;
  try {
    batch = await withoutCjx8FetchEnv(() =>
      ingestBatch([
        {
          title: "京东 抽纸整箱 到手29.9元",
          url: "https://cjx8.com/post/1234567",
          platform: "京东",
          description: "好价 https://item.jd.com/100012043978.html",
        },
      ])
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
  assert.equal(batch.added, 1);
  // 默认既不回访 /post/<id>，也不写入任何 cjx8 上游评论
  assert.equal(
    requested.filter((u) => /cjx8\.com\/post\//.test(u)).length,
    0,
    "CJX8_COMMENT_SYNC 未显式设为 1 时不得对 cjx8 详情页发起任何请求"
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM comments WHERE source = 'cjx8'"),
    0,
    "未回访详情页自然不应有 cjx8 上游评论"
  );
});

test("入库：平台推断走注册表（URL host / description 兜底），不是纯函数孤岛", async () => {
  await freshDb();
  const batch = await ingestBatch([
    { title: "好价整箱", url: "https://item.jd.com/123.html" },
    { title: "好券", description: "天猫超市", url: "https://example.com/x" },
  ]);
  assert.equal(batch.added, 2);
  const rows = await db.all<{ platform: string }>("SELECT platform FROM posts ORDER BY id ASC");
  assert.deepEqual(
    rows.map((row) => row.platform),
    ["京东", "淘宝"]
  );
});

test("入库：过期解析 high 写时间+置信度、low 只写置信度（真实写入路径断言）", async () => {
  await freshDb();
  const batch = await ingestBatch([
    {
      title: "1元红包，15分钟截止",
      url: "https://example.com/expiry-high",
      publishedAt: "2026-11-26 10:00:00",
    },
    {
      title: "今晚结束，最后机会",
      url: "https://example.com/expiry-low",
      publishedAt: "2026-11-26 10:00:00",
    },
  ]);
  assert.equal(batch.added, 2);
  const rows = await db.all<{ expires_at: string; expiry_confidence: number }>(
    "SELECT expires_at, expiry_confidence FROM posts ORDER BY id ASC"
  );
  assert.equal(rows[0].expires_at, "2026-11-26 10:15");
  assert.equal(rows[0].expiry_confidence, 2);
  assert.equal(rows[1].expires_at, "", "低置信不得写截止时间");
  assert.equal(rows[1].expiry_confidence, 1);
});
