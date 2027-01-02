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
import type { StoreTransaction } from "../src/lib/affiliate-store.ts";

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

test("入库：删除指纹黑名单命中后同源同 URL 不再重新灌回", async () => {
  await freshDb();
  const items: RawItem[] = [
    {
      title: "京东商品已不在推广中的测试帖",
      url: "https://jingfen.jd.com/detail/100012043978.html",
      platform: "京东",
    },
  ];

  const first = await ingestBatch(items);
  assert.equal(first.added, 1);
  const fp = String(
    (await db.one<{ fingerprint: string }>("SELECT fingerprint FROM posts LIMIT 1"))?.fingerprint ??
      ""
  );
  assert.ok(fp, "入库后应有 fingerprint");

  // 模拟「物理删除 + 写黑名单」：删帖、把 fingerprint 记入 deleted_fingerprints
  await db.run("DELETE FROM posts WHERE fingerprint = ?", [fp]);
  await db.run(
    "INSERT INTO deleted_fingerprints (fingerprint, reason, deleted_at) VALUES (?, ?, ?)",
    [fp, "2001104_not_in_promotion", "2026-12-14 00:00:00"]
  );

  const second = await ingestBatch(items);
  assert.equal(second.added, 0, "黑名单内的 fingerprint 不得重新入库");
  assert.equal(second.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0);
});

test("转链入库：sceneId=1 时主站 SKU 不发网关、不写 provider（当前生产）", async () => {
  await freshDb();
  await withJdEnv(async () => {
    process.env.JD_UNION_SCENE_ID = "1";
    const sku = testSku();
    const itemUrl = `https://item.jd.com/${sku}.html`;
    await withFetchStub(jdFetchHandler("", "", sku), async (calls) => {
      const batch = await withoutCjx8FetchEnv(() =>
        ingestBatch([{ title: "京东抽纸整箱 到手29.9元", url: itemUrl, platform: "京东" }])
      );
      assert.equal(batch.added, 1);
      const rows = await db.all<{ provider: string; target_url: string }>(
        "SELECT provider, target_url FROM post_links WHERE post_id = ?",
        [batch.ids[0]]
      );
      assert.equal(rows.length, 1, "原链行仍应入库");
      assert.equal(rows[0]?.provider, "", "sceneId=1 下不得写我方 provider");
      assert.equal(rows[0]?.target_url, itemUrl, "原链保留，不得升级为推广目标");
      assert.equal(calls.filter((u) => u === JD_API).length, 0, "不得为主站 SKU 打网关");
    });
  });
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

test("入库：去重使用计算后的到手价，标价更差的同款旧帖不再吞掉更好价", async () => {
  await freshDb();
  const title = "维达抽纸整箱装实惠装家庭装 到手39元";
  // 旧帖：同款、同标题，但库里记录的是更差价 79.9
  await db.run(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, price, status, published_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?)`,
    [
      channelId,
      title,
      title,
      "测试源 · 旧帖",
      "https://example.com/old-price",
      79.9,
      stamp(),
      stamp(),
    ]
  );

  // 新帖 item.price 未给，到手价 39 只能从标题抽出
  const batch = await ingestBatch([{ title, url: "https://example.com/better-price" }]);
  // priceMismatch(39, 79.9) 相对差 >15% → 价格豁免生效，不被相似度判重吞掉
  assert.equal(
    batch.added,
    1,
    "同款更好价不能被吞（去重必须看到计算后的 39，而不是 item.price 的空值）"
  );
  assert.equal(batch.skipped, 0);
  const rows = await db.all<{ price: number | null; source_url: string }>(
    "SELECT price, source_url FROM posts ORDER BY id ASC"
  );
  assert.equal(Number(rows[1]?.price), 39, "入库价格应为到手价 39");
  assert.equal(rows[1]?.source_url, "https://example.com/better-price");

  // 同价（到手价都 39）仍应判重：豁免只在真实价差 >15% 时生效
  const dup = await ingestBatch([{ title, url: "https://example.com/same-price" }]);
  assert.equal(dup.added, 0, "同价同款应判重");
  assert.equal(dup.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
});

test("入库：同批次候选池用计算后的到手价判重，正文原价不干扰同款更好价", async () => {
  await freshDb();
  const title = "维达抽纸整箱装实惠装家庭装 到手价";
  const batch = await ingestBatch([
    {
      title,
      url: "https://example.com/batch-a",
      description: "原价¥199 到手¥39 限量促销",
    },
    {
      title,
      url: "https://example.com/batch-b",
      description: "原价¥199 到手¥19.9 限量促销",
    },
  ]);
  assert.equal(batch.added, 2, "同批次第二条的更好价不能被第一条按无价判重吞掉");
  assert.equal(batch.skipped, 0);
  const prices = await db.all<{ price: number | null }>("SELECT price FROM posts ORDER BY id ASC");
  assert.deepEqual(
    prices.map((row) => Number(row.price)),
    [39, 19.9]
  );
});

test("入库：标题含「原价199元 券后39元」时 posts.price 取券后到手价而非原价", async () => {
  await freshDb();
  const batch = await ingestBatch([
    {
      title: "原价199元 券后39元 维达抽纸整箱装实惠装家庭装",
      url: "https://example.com/orig-vs-coupon",
    },
  ]);
  assert.equal(batch.added, 1);
  const row = await db.one<{ price: number | null }>("SELECT price FROM posts LIMIT 1");
  assert.equal(Number(row?.price), 39, "posts.price 必须是到手价 39，不是原价 199");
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
  // 拼多多群订单短链（file-link / group7）不是单品页，不能落成主按钮
  assert.equal(pickShopLink("https://file-link.pinduoduo.com/Lg4usnmuoY"), null);
  assert.equal(
    pickShopLink("https://mobile.yangkeduo.com/group7.html?group_order_id=3538501156483751520"),
    null
  );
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
  // 上游短链不是商品页（2026-12-14 起 /go 点击按原链放行、仍过白名单，但文案仍按落地页域名判），文案不能写成「京东直达链接」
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

/* ---------------- 联盟转链全覆盖（Task #1） ---------------- */

const JD_API = "https://api.jd.com/routerjson";
const JD_CLICK = JSON.stringify({
  jd_union_open_promotion_common_get_response: {
    result: JSON.stringify({
      code: "200",
      data: { clickURL: "https://union.click.jd.com/ours" },
    }),
  },
});

const AFFILIATE_ENV_KEYS = [
  "JD_UNION_ENABLED",
  "JD_UNION_APP_KEY",
  "JD_UNION_APP_SECRET",
  "JD_UNION_PID",
  "JD_UNION_SITE_ID",
  "JD_UNION_POSITION_ID",
  "JD_UNION_API_URL",
  "JD_UNION_SCENE_ID",
  "JD_UNION_MAX_RETRIES",
  "JD_UNION_QPS",
  "JD_UNION_CACHE_TTL_MS",
  "JD_UNION_ACCEPT_SHORT_LINK",
  "PDD_UNION_ENABLED",
  "PDD_UNION_CLIENT_ID",
  "PDD_UNION_CLIENT_SECRET",
  "PDD_UNION_PID",
  "TB_UNION_ENABLED",
  "TB_UNION_APP_KEY",
  "TB_UNION_APP_SECRET",
  "TB_UNION_ADZONE_ID",
  "TB_UNION_METHOD",
  "ALLOW_PRIVATE_SOURCES",
];

/**
 * 只开京东、其余平台强制关闭；每个用例结束原样恢复，不读取任何 .env 文件。
 * 转链入库用例使用 sceneId=2 验证“权限开通后的主站 SKU 转换路径”；
 * 生产当前 sceneId=1 的 SKU 降级由 tests/jd-union.test.ts 与 tests/affiliate.test.ts 锁定。
 */
async function withJdEnv<T>(fn: () => Promise<T>, allowPrivate = false): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of AFFILIATE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  Object.assign(process.env, {
    JD_UNION_ENABLED: "1",
    JD_UNION_APP_KEY: "test-key",
    JD_UNION_APP_SECRET: "test-secret-NEVER-LOG",
    JD_UNION_PID: "1234567",
    JD_UNION_SITE_ID: "7654321",
    JD_UNION_POSITION_ID: "99887766",
    JD_UNION_API_URL: JD_API,
    JD_UNION_SCENE_ID: "2",
    JD_UNION_MAX_RETRIES: "0",
    JD_UNION_QPS: "100",
    JD_UNION_CACHE_TTL_MS: "1000",
    ...(allowPrivate ? { ALLOW_PRIVATE_SOURCES: "1" } : {}),
  });
  try {
    return await fn();
  } finally {
    for (const key of AFFILIATE_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** mock transport：只认京东网关与线报酷详情页，绝不访问真实网络 */
async function withFetchStub<T>(
  handler: (url: string) => Response,
  fn: (calls: string[]) => Promise<T>
): Promise<T> {
  const savedFetch = globalThis.fetch;
  // 生产默认会做 DNS 复查；离线测试统一 mock 到公网 IP，不发真实 DNS 请求。
  const lookup = mock.method(dnsPromises, "lookup", ((_host: string) =>
    Promise.resolve([
      { address: "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = savedFetch;
    lookup.mock.restore();
  }
}

function testSku(): string {
  return `${String(Date.now()).slice(-8)}${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
}

function jdFetchHandler(detailUrl: string, detailHtml: string, sku: string) {
  return (url: string): Response => {
    if (url === JD_API) return new Response(JD_CLICK, { status: 200 });
    if (url === detailUrl) return new Response(detailHtml, { status: 200 });
    throw new Error(`意外的网络请求：${url}（SKU ${sku}）`);
  };
}

test("转链入库：来源商品 URL 参与转链，原链行原地升级且只留一行", async () => {
  await freshDb();
  await withJdEnv(async () => {
    const sku = testSku();
    const itemUrl = `https://item.jd.com/${sku}.html?utm_source=outer&spm=a`;
    await withFetchStub(jdFetchHandler("", "", sku), async (calls) => {
      const batch = await withoutCjx8FetchEnv(() =>
        ingestBatch([{ title: "京东抽纸整箱 到手29.9元", url: itemUrl, platform: "京东" }])
      );
      assert.equal(batch.added, 1);
      const rows = await db.all<{
        raw_url: string;
        target_url: string;
        provider: string;
        label: string;
      }>("SELECT raw_url, target_url, provider, label FROM post_links WHERE post_id = ?", [
        batch.ids[0],
      ]);
      assert.equal(rows.length, 1, "同商品不能因为转链多插一行");
      assert.equal(rows[0]?.raw_url, itemUrl, "原链行保留，转链只改 target/provider");
      assert.equal(rows[0]?.target_url, "https://union.click.jd.com/ours");
      assert.equal(rows[0]?.provider, "jd");
      assert.equal(rows[0]?.label, "去京东购买");
      assert.equal(calls.filter((u) => u === JD_API).length, 1, "只打一次自家网关");
    });
  });
});

test("转链入库：RSS 原始 description 的锚点 href 可转链，posts.content 不显示 URL", async () => {
  await freshDb();
  await withJdEnv(async () => {
    const sku = testSku();
    const productUrl = `https://item.jd.com/${sku}.html?utm_source=rss&amp;spm=x`;
    const rawDescription = `<p>点此下单 <a href="${productUrl}">下单</a></p>`;
    await withFetchStub(jdFetchHandler("", "", sku), async () => {
      const batch = await withoutCjx8FetchEnv(() =>
        ingestBatch([
          {
            title: "京东抽纸 到手9.9元",
            url: "https://www.cjx8.com/post/123",
            platform: "京东",
            description: rawDescription,
          },
        ])
      );
      assert.equal(batch.added, 1);
      const post = await queries.getPost(batch.ids[0]);
      assert.ok(post?.content && !post.content.includes("https://"), "href 只喂转链，不改正文展示");
      const rows = await db.all<{ target_url: string; provider: string }>(
        "SELECT target_url, provider FROM post_links WHERE post_id = ?",
        [batch.ids[0]]
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.target_url, "https://union.click.jd.com/ours");
      assert.equal(rows[0]?.provider, "jd");
    });
  });
});

test("后台建帖：手填来源 URL 转链后原地升级，provider=jd 且只留一行", async () => {
  await freshDb();
  await withJdEnv(async () => {
    const sku = testSku();
    const linkUrl = `https://item.jd.com/${sku}.html?utm_source=admin&spm=y`;
    await withFetchStub(jdFetchHandler("", "", sku), async () => {
      const id = await queries.createPost({
        channelId,
        title: "后台手建 京东抽纸 9.9元",
        content: "手动录入的线报正文",
        platform: "京东",
        status: "published",
        linkUrl,
      });
      const rows = await db.all<{ raw_url: string; target_url: string; provider: string }>(
        "SELECT raw_url, target_url, provider FROM post_links WHERE post_id = ?",
        [id]
      );
      assert.equal(rows.length, 1, "createPost 不得给同一链接插第二行");
      assert.equal(rows[0]?.raw_url, linkUrl);
      assert.equal(rows[0]?.target_url, "https://union.click.jd.com/ours");
      assert.equal(rows[0]?.provider, "jd");
    });
  });
});

test("后台建帖：手填上游归因链（s.click.taobao.com）不落 post_links 行", async () => {
  await freshDb();
  await withJdEnv(async () => {
    // 本用例只验证写库口径：显式关掉京东，确保 createPost 不发任何请求
    delete process.env.JD_UNION_ENABLED;
    const linkUrl = "https://s.click.taobao.com/xxxx";
    await withFetchStub(
      () => new Response("unexpected", { status: 500 }),
      async (calls) => {
        const id = await queries.createPost({
          channelId,
          title: "后台手填 淘宝客上游链 19.9元",
          content: "手动录入的线报正文",
          platform: "淘宝",
          status: "published",
          linkUrl,
        });
        assert.equal(calls.length, 0, "上游归因链不应触发任何网络请求");
        assert.equal(
          await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [id]),
          0,
          "provider 为空的上游链落库无意义（与采集侧 safeLink 同一口径；2026-12-14 起 /go 点击放行原链、由白名单闸门兜底）"
        );
      }
    );
  });
});

test("正文回填：补齐正文后补一次转链，单帖只跑一轮预算", async () => {
  await freshDb();
  await withJdEnv(async () => {
    const { backfillIxbkDetails } = await import("../src/lib/detail-backfill.ts");
    const sku = testSku();
    const detailUrl = `https://news.ixbk.net/detail/${sku}`;
    const detailHtml = `<html><body><div class="article-content">
      <p>好价 https://item.jd.com/${sku}.html?utm_source=detail 速抢</p>
      <p>叠加券后到手19.9元，限量促销说明文字</p>
    </div></body></html>`;
    const id = await queries.createPost({
      channelId,
      title: "京东抽纸",
      content: "京东抽纸",
      platform: "京东",
      status: "published",
    });
    await db.run("UPDATE posts SET source_url = ? WHERE id = ?", [detailUrl, id]);

    await withFetchStub(jdFetchHandler(detailUrl, detailHtml, sku), async (calls) => {
      const result = await backfillIxbkDetails({ postId: id, delayMs: 0 });
      assert.equal(result.updated, 1, "前置条件：正文确实被补齐");
      const post = await queries.getPost(id);
      assert.ok(post?.content.includes(sku), "回填后的正文应含商品 URL");
      const rows = await db.all<{ target_url: string; provider: string }>(
        "SELECT target_url, provider FROM post_links WHERE post_id = ?",
        [id]
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.target_url, "https://union.click.jd.com/ours");
      assert.equal(rows[0]?.provider, "jd");
      assert.equal(calls.filter((u) => u === JD_API).length, 1, "单帖只补一次转链");
    });
  }, true);
});

test("归一化幂等：转链 rawUrl 带/不带 utm 都匹配同一行，未配置零请求", async () => {
  await freshDb();
  await withJdEnv(async () => {
    // 本用例只验证写库归一化：显式关掉京东，确保 createPost / store 都不发请求
    delete process.env.JD_UNION_ENABLED;
    const affiliate = await import("../src/lib/affiliate-store.ts");
    const sku = testSku();
    const rawUrl = `https://item.jd.com/${sku}.html?utm_source=keep&spm=y`;
    const id = await queries.createPost({
      channelId,
      title: "归一化幂等测试",
      content: "正文没有链接",
      platform: "京东",
      status: "published",
      linkUrl: rawUrl,
    });
    await withFetchStub(
      () => new Response("unexpected", { status: 500 }),
      async (calls) => {
        const written = await affiliate.storeAffiliateLinks(id, [
          {
            provider: "jd",
            rawUrl: `https://item.jd.com/${sku}.html`,
            status: "converted",
            targetUrl: "https://union.click.jd.com/ours",
            label: "去京东购买",
          },
        ]);
        assert.equal(written, 1);
        assert.equal(calls.length, 0, "未配置任何 provider 时不得发请求");
        const rows = await db.all<{ raw_url: string; target_url: string; provider: string }>(
          "SELECT raw_url, target_url, provider FROM post_links WHERE post_id = ?",
          [id]
        );
        assert.equal(rows.length, 1, "归一化后必须命中同一行，不能插第二行");
        assert.equal(rows[0]?.raw_url, rawUrl);
        assert.equal(rows[0]?.target_url, "https://union.click.jd.com/ours");
        assert.equal(rows[0]?.provider, "jd");
      }
    );
  });
});

test("storeAffiliateLinks：仅 unresolved/非法结果时零 SELECT；并发重复调用同键只留 1 行", async () => {
  await freshDb();
  const affiliate = await import("../src/lib/affiliate-store.ts");
  const sku = testSku();
  const id = await queries.createPost({
    channelId,
    title: "storeAffiliateLinks 事务与零读测试",
    content: "正文没有链接",
    platform: "京东",
    status: "published",
  });

  let txCalls = 0;
  const spyTx: StoreTransaction = async () => {
    txCalls += 1;
    throw new Error("不应进入事务执行 SELECT");
  };
  const written = await affiliate.storeAffiliateLinks(
    id,
    [
      {
        provider: "jd",
        rawUrl: `https://item.jd.com/${sku}.html`,
        status: "unresolved",
        label: "去京东购买",
      },
      {
        provider: "jd",
        rawUrl: `https://item.jd.com/${sku}.html`,
        status: "converted",
        targetUrl: "https://evil.example.com/steal",
        label: "去京东购买",
      },
      {
        provider: "jd",
        rawUrl: "https://evil.example.com/raw",
        status: "converted",
        targetUrl: "https://union.click.jd.com/ours",
        label: "去京东购买",
      },
    ],
    { transaction: spyTx }
  );
  assert.equal(written, 0);
  assert.equal(txCalls, 0, "无合格 converted 结果连 SELECT 都不发");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [id]), 0);

  // 并发 + 重复调用：归一化键相同的 utm/spm 变体不得堆重复行
  const writes = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      affiliate.storeAffiliateLinks(id, [
        {
          provider: "jd",
          rawUrl: `https://item.jd.com/${sku}.html?utm_source=c${i}&spm=s${i}`,
          status: "converted",
          targetUrl: `https://union.click.jd.com/c${i}`,
          label: "去京东购买",
        },
      ])
    )
  );
  assert.equal(
    writes.reduce((a, b) => a + b, 0),
    5
  );
  const rows = await db.all<{ raw_url: string; target_url: string; provider: string }>(
    "SELECT raw_url, target_url, provider FROM post_links WHERE post_id = ?",
    [id]
  );
  assert.equal(rows.length, 1, "重复/并发调用后同归一化键行数必须为 1");
  assert.equal(rows[0]?.raw_url, `https://item.jd.com/${sku}.html`);
  assert.equal(rows[0]?.provider, "jd");
});

test("storeAffiliateLinks：同归一化键存在 provider 空行与推广行时优先更新推广行", async () => {
  await freshDb();
  const affiliate = await import("../src/lib/affiliate-store.ts");
  const sku = testSku();
  const rawUrl = `https://item.jd.com/${sku}.html?utm_source=outer`;
  const id = await queries.createPost({
    channelId,
    title: "同键多行优先推广行测试",
    content: "正文没有链接",
    platform: "京东",
    status: "published",
    linkUrl: rawUrl,
  });
  // 模拟历史遗留：同归一化键既有无 provider 原链行，又有我方推广行
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
     VALUES (?, ?, ?, '去京东购买', 0, 'jd')`,
    [id, `https://item.jd.com/${sku}.html`, "https://union.click.jd.com/old"]
  );

  const written = await affiliate.storeAffiliateLinks(id, [
    {
      provider: "jd",
      rawUrl,
      status: "converted",
      targetUrl: "https://union.click.jd.com/new",
      label: "去京东购买",
    },
  ]);
  assert.equal(written, 1);
  const rows = await db.all<{ target_url: string; provider: string }>(
    "SELECT target_url, provider FROM post_links WHERE post_id = ? ORDER BY id ASC",
    [id]
  );
  assert.equal(rows.length, 2, "不删除历史行，只更新选中的那一行");
  assert.equal(rows[0]?.target_url, rawUrl, "provider 为空的原链行不得被改写");
  assert.equal(rows[1]?.target_url, "https://union.click.jd.com/new", "应更新 provider='jd' 行");
});
