import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { buildTermDictionary, collectPostText, rankSuggestions } from "../src/lib/suggest-core.ts";
import { invalidateReadCache } from "../src/lib/cache.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";

type DbModule = typeof import("../src/lib/db.ts");
type SuggestModule = typeof import("../src/lib/suggest.ts");

// src/ 内部 import 不带扩展名，测试进程补 .ts 解析钩子（同 tests/queries.test.ts）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-suggest-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let suggestions: SuggestModule;
let channelId = 0;
let seq = 0;

before(async () => {
  // DB_PATH 必须在 import db.ts 之前设置：db.ts 里 DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  suggestions = await import("../src/lib/suggest.ts");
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
  suggestions.clearSuggestCache();
  seq = 0;
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
}

async function seedPost(title: string, platform: string): Promise<number> {
  seq += 1;
  const at = stampMinutesAgo(0);
  return db.insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', ?, 'published', 0, 0, 0, 0, ?, ?, ?)`,
    [channelId, title, title, platform, at, `suggest-test-${seq}`, at]
  );
}

type NamesCache = Map<string, { value: unknown; expiresAt: number }>;
function namesCache(): NamesCache {
  const g = globalThis as unknown as { __zhxbCache?: NamesCache };
  if (!g.__zhxbCache) g.__zhxbCache = new Map();
  return g.__zhxbCache;
}

test("词表：中文 n-gram 频次过滤、英文词独立门槛", () => {
  const titles = [
    "清风抽纸24包 13元",
    "心相印抽纸24包 29.8元",
    "斑布抽纸6提 14.5元",
    "维达抽纸10包 19.9元",
    "京东抽纸24包 29.9元",
    "拼多多抽纸24包 25元",
    "淘宝抽纸24包 21元",
    "苏宁抽纸8包 15元",
    "JD好价 京东秒杀",
    "jd搜 红包",
    "jd签到 京东",
  ];
  const dict = buildTermDictionary(titles);

  assert.ok(dict.has("抽纸"), "高频两字词应进入词表");
  assert.ok((dict.get("抽纸") ?? 0) >= 8);
  assert.ok(dict.has("jd"), "英文词门槛更低");
  assert.ok(!dict.has("24"), "纯数字不当建议词");
  assert.ok(!dict.has("包到"), "低频碎片被过滤");
});

test("词表：噪声词与采集模板行不参与挖词", () => {
  const text = collectPostText({
    title: "京东秒杀好价",
    content:
      "限时抢购入口见正文\n来源：线报酷 · 最新线报\n抓取时间：2026-11-03 12:00\n详情 https://www.jd.com/abc.html",
  });

  assert.ok(!text.includes("来源：线报酷"), "模板行应被剔除");
  assert.ok(!text.includes("抓取时间"), "模板行应被剔除");

  // 正文语料：不同标题都带同一个正文真词，才能达到词频门槛且不被长词吸收
  const bodies = [
    "秒杀开启",
    "秒杀价29.9",
    "京东秒杀专场",
    "秒杀入口",
    "淘宝秒杀",
    "秒杀好价",
    "整点秒杀",
    "秒杀进行中",
    "拼多多秒杀",
  ];
  const dict = buildTermDictionary(bodies.map((body) => `${body}${text}`));
  for (const noise of ["www", "com", "html", "https", "抓取", "时间"]) {
    assert.ok(!dict.has(noise), `${noise} 不应进入词表`);
  }
  assert.ok(dict.has("秒杀"), "正文里的真词应进入词表");
});

test("词表：短碎片被同频长词吸收", () => {
  const titles = [
    "白象经典方便面",
    "白象经典方便面 5 连包",
    "白象经典方便面 整箱",
    "白象经典方便面 汤好喝",
    "白象经典方便面 12袋",
    "白象经典方便面 特价",
    "白象经典方便面 到手14.9",
    "白象经典方便面 拍两件",
  ];
  const dict = buildTermDictionary(titles);

  assert.ok(dict.has("白象经典"), "长词保留");
  assert.ok(!dict.has("白象"), "只作为长词前缀出现的碎片被丢弃");
  assert.ok(!dict.has("白象经"), "3 字碎片同样被吸收");
});

test("排序：搜索词 > 频道/平台名 > 标题词频", () => {
  const terms = buildTermDictionary([
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "京东抽纸24包",
    "抽纸24包 京东自营",
    "抽纸10包 京东",
    "清风抽纸6包",
  ]);
  const result = rankSuggestions("抽", {
    terms,
    popular: [{ q: "抽纸什么时候补货", hits: 12 }],
    names: ["京东", "淘宝"],
    limit: 5,
  });

  assert.equal(result[0].text, "抽纸什么时候补货", "真实搜索词排第一");
  assert.ok(
    result.some((item) => item.text === "抽纸" && item.kind === "term"),
    "标题词频里的候选词应出现"
  );
});

test("词表与名称只做前缀匹配，避免跨词碎片", () => {
  const result = rankSuggestions("红包", {
    terms: new Map([
      ["红包", 99], // 与输入完全一致 → 应被丢弃
      ["红包雨", 5],
      ["领红包", 30], // 包含命中，不再建议
      ["签到", 50],
    ]),
    popular: [],
    names: ["超级红包"],
    limit: 4,
  });

  assert.ok(!result.some((item) => item.text === "红包"), "与输入相同的不建议");
  assert.deepEqual(
    result.map((item) => item.text),
    ["红包雨"]
  );
});

test("真实搜索词允许包含命中（用户自己搜过的完整词）", () => {
  const result = rankSuggestions("红包", {
    terms: new Map(),
    popular: [{ q: "超级红包", hits: 3 }],
    names: [],
    limit: 3,
  });
  assert.deepEqual(
    result.map((item) => [item.text, item.kind]),
    [["超级红包", "query"]]
  );

  const long = rankSuggestions("抽".repeat(80), { terms: new Map(), popular: [], names: [] });
  assert.deepEqual(long, []);
});

test("空输入：返回热门搜索词", () => {
  const result = rankSuggestions("  ", {
    terms: new Map([["抽纸", 10]]),
    popular: [
      { q: "红包", hits: 20 },
      { q: "抽纸", hits: 5 },
    ],
    names: ["京东"],
    limit: 2,
  });
  assert.deepEqual(
    result.map((item) => [item.text, item.kind]),
    [
      ["红包", "query"],
      ["抽纸", "query"],
    ]
  );
});

test("suggestNames 查询缓存：命中不重扫、写失效后可重建（C5）", async () => {
  // 可证伪点：去掉 suggestNames 的 cached() 包裹后本用例必红——
  // ② 会重新执行全表 DISTINCT 拿到被改掉的平台名，缓存键 suggest:names 也不会存在；
  // ③ 若失效路径不通，写入的新平台名不会在 suggest() 结果里出现。
  await freshDb();
  const firstPost = await seedPost("缓存测试首帖", "考拉海购");
  assert.ok(firstPost > 0);

  // ① 首次 suggest() 触发查询，平台名进入建议（kind=name，前缀匹配输入「考拉」）
  const first = await suggestions.suggest("考拉");
  assert.ok(
    first.some((item) => item.kind === "name" && item.text === "考拉海购"),
    "首次查询应拿到 posts.platform 里的平台名建议"
  );
  const cache = namesCache();
  assert.ok(cache.has("suggest:names"), "首次查询应写入 globalThis 缓存键 suggest:names");

  // ② 同一进程内第二次相同调用命中缓存，不再回源 SQL。
  // 用 runNoCache 直接改库（它刻意不清读缓存），并清掉词表缓存避免干扰；
  // 若 suggestNames 没被包裹，第二次会重新查库读到「唯品会」而不再返回「考拉海购」→ 断言失败。
  await db.runNoCache("UPDATE posts SET platform = ? WHERE platform = ?", ["唯品会", "考拉海购"]);
  suggestions.clearSuggestCache();
  const second = await suggestions.suggest("考拉");
  assert.ok(
    second.some((item) => item.kind === "name" && item.text === "考拉海购"),
    "第二次必须命中缓存返回旧平台名；若重新全表扫描会拿到改后的「唯品会」"
  );

  // ③ 调用 invalidateReadCache() 后再次 suggest() 能拿到新写入的平台名，证明失效路径通
  invalidateReadCache();
  assert.equal(cache.has("suggest:names"), false, "invalidateReadCache 应清掉 suggest:names 键");
  const third = await suggestions.suggest("唯品");
  assert.ok(
    third.some((item) => item.kind === "name" && item.text === "唯品会"),
    "失效后应重建缓存并拿到新写入的平台名"
  );
  assert.equal(
    third.some((item) => item.kind === "name" && item.text === "考拉海购"),
    false,
    "失效后不应再返回旧平台名"
  );
});
