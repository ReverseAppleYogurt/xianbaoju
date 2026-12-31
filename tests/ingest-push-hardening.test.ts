/**
 * 入库 / 推送加固回归测试（离线）：
 * 1. dispatchPost 空 catch 可观测（push_dispatch_failed）；
 * 2. cjx8 替换式去重：旧帖已推送过则本次不再二次推送（replacementHadPushLogs + 真实入库路径）；
 * 3. 正文强价格语境回退抽取（extractPriceFromContent，满减/原价不误抽）；
 * 4. 通道级合并窗口按秒精确（stampSecondsAgo + isWithinMergeWindow）；
 * 5. Web Push 部分失败明细并入 ok 日志 + webpush_partial_failure 告警；
 * 6. runActiveSources dueOnly 走 schedule-policy.selectDueSources（源码契约）。
 *
 * 与 ingest.test.ts / dedupe-cjx8.test.ts 相同：DB_PATH 指向 os.tmpdir() 独立库，
 * 每个用例前删库重开；出站请求全部用本地 stub，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

type DbModule = typeof import("../src/lib/db.ts");
type IngestModule = typeof import("../src/lib/ingest.ts");
type AiModule = typeof import("../src/lib/ai.ts");
type FormatModule = typeof import("../src/lib/format.ts");
type PolicyModule = typeof import("../src/lib/push-policy.ts");
type PushModule = typeof import("../src/lib/push.ts");
type FeedPost = import("../src/lib/types.ts").FeedPost;

register("./support/loader.mjs", import.meta.url);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

/** 提取顶层函数源码，用于可证伪的源码契约断言（与 push-policy.test.ts 同口径） */
function functionSource(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `缺少 ${signature}`);
  const end = src.indexOf("\n}", start + signature.length);
  assert.ok(end > start, `未找到 ${signature} 的函数结束`);
  return src.slice(start, end + 2);
}

const TMP_DIR = path.join(os.tmpdir(), `zhxb-ingest-push-hardening-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let ingest: IngestModule;
let ai: AiModule;
let format: FormatModule;
let policy: PolicyModule;
let push: PushModule;
let channelId = 0;

type WebpushLike = {
  sendNotification: (sub: unknown, payload?: unknown, opts?: unknown) => Promise<unknown>;
  generateVAPIDKeys: () => { publicKey: string; privateKey: string };
};
let webpush: WebpushLike;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.AI_API_KEY;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  ingest = await import("../src/lib/ingest.ts");
  ai = await import("../src/lib/ai.ts");
  format = await import("../src/lib/format.ts");
  policy = await import("../src/lib/push-policy.ts");
  push = await import("../src/lib/push.ts");
  webpush = (await import("web-push")).default as unknown as WebpushLike;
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
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

/** 本地 fetch stub：只记录 URL 并返回 200，绝不访问真实网络 */
async function withFetchStub<T>(
  handler: (url: string) => Response,
  fn: (calls: string[]) => Promise<T>
): Promise<T> {
  const savedFetch = globalThis.fetch;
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
  }
}

/** 捕获 console.warn 输出（每条一行文本），结束后原样恢复 */
async function captureWarn<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const saved = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.warn = saved;
  }
}

async function addBarkChannel(server = "https://8.8.8.8"): Promise<number> {
  return db.insert(
    `INSERT INTO push_channels (user_id, name, type, config, enabled, fail_count, created_at)
     VALUES (0, ?, 'bark', ?, 1, 0, ?)`,
    ["测试 Bark", JSON.stringify({ key: "k", server }), format.stamp()]
  );
}

/* ------------------------- 1. extractPriceFromContent ------------------------- */

test("extractPriceFromContent：只认强到手价语境，满减/原价不误抽", () => {
  // 明确不得误抽为到手价的反例
  assert.equal(ai.extractPriceFromContent("满200减20元券"), null);
  assert.equal(ai.extractPriceFromContent("满200减20元券 限时领取"), null);
  assert.equal(ai.extractPriceFromContent("原价 99 元"), null);
  assert.equal(ai.extractPriceFromContent("原价 ¥99"), null, "原价后的 ¥ 不是到手价");
  assert.equal(ai.extractPriceFromContent("日常价￥199"), null);
  assert.equal(ai.extractPriceFromContent(""), null);
  assert.equal(ai.extractPriceFromContent("没有价格信息"), null);

  // 正例：关键词语境 / 货币符号
  assert.equal(ai.extractPriceFromContent("原价99元 到手价59.9元"), 59.9);
  assert.equal(ai.extractPriceFromContent("原价¥99 券后¥59.9"), 59.9);
  assert.equal(ai.extractPriceFromContent("特价 19.9 元"), 19.9);
  assert.equal(ai.extractPriceFromContent("仅需¥9.9"), 9.9);
  assert.equal(ai.extractPriceFromContent("低至 5.5"), 5.5);
  assert.equal(ai.extractPriceFromContent("实付：39.90元"), 39.9);
  assert.equal(ai.extractPriceFromContent("券后价 29.9"), 29.9);
  assert.equal(ai.extractPriceFromContent("折后价: ￥12.5"), 12.5);
  assert.equal(ai.extractPriceFromContent("【¥42.34起】洗发水"), 42.34);
  // Validator 补测：量词跟在数字后不是价格；运费/定金/价值等语境标签也不是到手价
  assert.equal(
    ai.extractPriceFromContent("到手2件 券后19.9元"),
    19.9,
    "到手2件 不是价格，回退到券后"
  );
  assert.equal(ai.extractPriceFromContent("到手1箱 实付39.9"), 39.9);
  assert.equal(ai.extractPriceFromContent("运费¥10 商品¥99"), 99);
  assert.equal(ai.extractPriceFromContent("价值¥99 现价¥59"), 59);
  assert.equal(ai.extractPriceFromContent("定金¥20 尾款¥80"), 80);
  assert.equal(ai.extractPriceFromContent("直降¥20"), null);
  assert.equal(ai.extractPriceFromContent("领券¥5 满99可用"), null);
  assert.equal(ai.extractPriceFromContent("已售¥0"), null);
  assert.equal(ai.extractPriceFromContent("到手价59.9元"), 59.9, "正常到手价不受量词守卫影响");
});

test("入库：标题无价格语境时回退正文强价格抽取；原价/满减不写 price", async () => {
  await freshDb();
  const batch = await ingest.ingestItems({
    sourceId: 900_011,
    sourceName: "测试源 · 正文抽价",
    sourceUrl: "https://example.com/feed",
    channelId,
    items: [
      {
        title: "云南白药牙膏家庭装",
        url: "https://example.com/p/body-price-1",
        description: "<p>原价99元 到手价59.9元</p>",
      },
      {
        title: "蓝月亮洗手液补充装",
        url: "https://example.com/p/body-price-2",
        description: "<p>满200减20元券 原价 39 元</p>",
      },
      {
        title: "维达抽纸整箱实惠装",
        url: "https://example.com/p/body-price-3",
        description: "<p>券后价 ¥29.9</p>",
      },
      {
        title: "心相印湿巾便携装",
        url: "https://example.com/p/body-price-4",
        price: 25,
        description: "<p>到手价 59.9 元</p>",
      },
    ],
    push: false,
  });
  assert.equal(batch.added, 4);
  const rows = await db.all<{ price: number | null }>("SELECT price FROM posts ORDER BY id ASC");
  assert.deepEqual(
    rows.map((row) => (row.price === null ? null : Number(row.price))),
    [59.9, null, 29.9, 25],
    "正文回退只补标题缺失的强语境价格；满减/原价保持 null；item.price 仍最高优先"
  );
});

/* ------------------------- 2. cjx8 替换不二次推送 ------------------------- */

test("replacementHadPushLogs：旧帖有 push_logs 为 true，无记录/空/非法 id 为 false", async () => {
  await freshDb();
  const first = await ingest.ingestItems({
    sourceId: 900_001,
    sourceName: "线报酷 · 最新线报",
    sourceUrl: "https://example.com/feed",
    channelId,
    items: [
      {
        title: "蓝月亮洗衣液2kg瓶装 券后19.9元",
        url: "https://example.com/ixbk/hpl-1",
        price: 19.9,
      },
    ],
    push: false,
  });
  const postId = first.ids[0];
  assert.ok(postId > 0);

  assert.equal(await ingest.replacementHadPushLogs([postId]), false);
  assert.equal(await ingest.replacementHadPushLogs([postId, 999_999]), false);
  assert.equal(await ingest.replacementHadPushLogs([]), false);
  assert.equal(await ingest.replacementHadPushLogs([0, -1, 1.5]), false, "非法 id 被过滤");

  // Validator 补测：只有 status='error' 的推送记录不算「已触达」，不抑制替换推送
  const second = await ingest.ingestItems({
    sourceId: 900_002,
    sourceName: "线报酷 · 最新线报",
    sourceUrl: "https://example.com/feed",
    channelId,
    items: [
      {
        title: "维达抽纸3层100抽x24包 券后29.9元",
        url: "https://example.com/ixbk/hpl-2",
        price: 29.9,
      },
    ],
    push: false,
  });
  const postId2 = second.ids[0];
  assert.ok(postId2 > 0);
  await db.run(
    `INSERT INTO push_logs (channel_id, post_id, type, status, detail, created_at)
     VALUES (?, ?, 'bark', 'error', 'send failed', ?)`,
    [1, postId2, format.stamp()]
  );
  assert.equal(
    await ingest.replacementHadPushLogs([postId2]),
    false,
    "error 行不算已送达，替换后应照常推送"
  );

  await db.run(
    `INSERT INTO push_logs (channel_id, post_id, type, status, detail, created_at)
     VALUES (?, ?, 'bark', 'ok', '', ?)`,
    [1, postId, format.stamp()]
  );
  assert.equal(await ingest.replacementHadPushLogs([postId]), true);
  assert.equal(
    await ingest.replacementHadPushLogs([999_999, postId]),
    true,
    "多 id 参数化 IN 命中"
  );
  assert.equal(await ingest.replacementHadPushLogs([999_999]), false);
});

test("入库：cjx8 替换已推送过的非 cjx8 旧帖时不再二次推送；旧帖未推送过则照常推送", async () => {
  const title = "美丽雅一次性食品保鲜袋25×17cm500只 10.9元";

  // 场景 A：旧帖已通过真实 dispatchPost 推送过（push_logs 有 ok 记录）
  await freshDb();
  await addBarkChannel();
  await withFetchStub(
    () => new Response("", { status: 200 }),
    async (calls) => {
      const first = await ingest.ingestItems({
        sourceId: 900_001,
        sourceName: "线报酷 · 最新线报",
        sourceUrl: "https://example.com/feed",
        channelId,
        items: [{ title, url: "https://example.com/ixbk/push-replace-1", price: 10.9 }],
      });
      assert.equal(first.added, 1);
      assert.equal(first.pushed, 1, "首次入库正常推送 1 个通道");
      assert.equal(calls.length, 1);
      const oldId = first.ids[0];
      assert.equal(
        await countRows("SELECT COUNT(*) AS c FROM push_logs WHERE post_id = ? AND status = 'ok'", [
          oldId,
        ]),
        1
      );

      const second = await ingest.ingestItems({
        sourceId: 900_002,
        sourceName: "测试cjx8源",
        sourceUrl: "https://cjx8.com/openapi/post",
        channelId,
        items: [{ title, url: "https://cjx8.com/post/2401001", price: 10.9 }],
      });
      assert.equal(second.added, 1, "替换后 cjx8 新帖照常入库");
      assert.equal(second.ids.length, 1);
      assert.equal(second.pushed, 0, "旧帖已推送过：本次替换不得二次推送");
      assert.equal(calls.length, 1, "替换条目不得再发出站推送请求");
      assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
      const kept = await db.one<{ id: number; source_url: string }>(
        "SELECT id, source_url FROM posts"
      );
      assert.equal(kept?.source_url, "https://cjx8.com/post/2401001");
      assert.equal(
        await countRows("SELECT COUNT(*) AS c FROM push_logs WHERE post_id = ?", [kept!.id]),
        0,
        "被抑制的替换帖不写 push_logs（旧帖日志已随 deletePost 清理）"
      );
    }
  );

  // 场景 B：旧帖从未推送过（首条 push: false）→ 替换后的新帖照常推送
  const titleB = "三只松鼠手撕面包1kg整箱 券后19.9元";
  await freshDb();
  await addBarkChannel();
  await withFetchStub(
    () => new Response("", { status: 200 }),
    async (calls) => {
      const first = await ingest.ingestItems({
        sourceId: 900_001,
        sourceName: "线报酷 · 最新线报",
        sourceUrl: "https://example.com/feed",
        channelId,
        items: [{ title: titleB, url: "https://example.com/ixbk/push-replace-2", price: 19.9 }],
        push: false,
      });
      assert.equal(first.added, 1);
      assert.equal(calls.length, 0);

      const second = await ingest.ingestItems({
        sourceId: 900_002,
        sourceName: "测试cjx8源",
        sourceUrl: "https://cjx8.com/openapi/post",
        channelId,
        items: [{ title: titleB, url: "https://cjx8.com/post/2401002", price: 19.9 }],
      });
      assert.equal(second.added, 1);
      assert.equal(second.pushed, 1, "旧帖从未推送：替换后的新帖应照常推送");
      assert.equal(calls.length, 1);
      const kept = await db.one<{ id: number; source_url: string }>(
        "SELECT id, source_url FROM posts"
      );
      assert.equal(kept?.source_url, "https://cjx8.com/post/2401002");
      assert.equal(
        await countRows("SELECT COUNT(*) AS c FROM push_logs WHERE post_id = ? AND status = 'ok'", [
          kept!.id,
        ]),
        1
      );
    }
  );
});

test("ingest 源码契约：替换分支删前查 push_logs 并据此跳过 dispatchPost；空 catch 已可观测", () => {
  const src = read("src/lib/ingest.ts");
  const fn = functionSource(src, "export async function replacementHadPushLogs");
  assert.match(fn, /SELECT COUNT\(\*\) AS c FROM push_logs WHERE post_id IN \(/);
  assert.match(fn, /valid\.map\(\(\) => "\?"\)\.join\(", "\)/);
  assert.match(fn, /Number\(row\?\.c \?\? 0\) > 0/);

  const checkAt = src.indexOf("suppressPush = await replacementHadPushLogs(plan.deleteIds)");
  const deleteAt = src.indexOf("await deleteNonCjx8Duplicates(plan.deleteIds) : false");
  assert.ok(checkAt > 0, "替换分支必须调用 replacementHadPushLogs");
  assert.ok(deleteAt > 0, "替换分支必须保留 deleteNonCjx8Duplicates");
  assert.ok(checkAt < deleteAt, "必须在删除旧帖前查 push_logs（deletePost 会连 push_logs 一起删）");
  assert.match(src, /if \(input\.push !== false && !suppressPush\)/);
  assert.match(src, /event: "push_dispatch_failed"/);
  assert.match(src, /reason: err instanceof Error \? err\.message\.slice\(0, 160\) : "unknown"/);
  assert.doesNotMatch(src, /catch \{\s*\/\* 推送失败不影响入库 \*\/\s*\}/);
});

test("入库：dispatchPost 抛错时入库不受影响，但 push_dispatch_failed 告警可观测", async () => {
  await freshDb();
  // 故意破坏 push_channels 表，让 dispatchPost 内的 getEnabledPushChannels 抛错
  await db.run("DROP TABLE push_channels");
  const { result: batch, lines } = await captureWarn(() =>
    ingest.ingestItems({
      sourceId: 900_003,
      sourceName: "测试源 · 推送异常",
      sourceUrl: "https://example.com/feed",
      channelId,
      items: [
        {
          title: "京东抽纸整箱装 到手29.9元",
          url: "https://example.com/ixbk/dispatch-fail-1",
          price: 29.9,
        },
      ],
    })
  );
  assert.equal(batch.added, 1, "推送异常不影响入库");
  assert.equal(batch.pushed, 0, "pushed 语义不变");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const events = lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((row): row is Record<string, unknown> => !!row && row.event === "push_dispatch_failed");
  assert.equal(events.length, 1, `应输出一条 push_dispatch_failed，实际：${lines.join(" | ")}`);
  assert.equal(events[0].postId, batch.ids[0]);
  assert.equal(typeof events[0].reason, "string");
  assert.ok(String(events[0].reason).length > 0 && String(events[0].reason).length <= 160);
});

/* ------------------------- 3. 合并窗口按秒精确 ------------------------- */

test("stampSecondsAgo：按秒回退（不再向上取整到分钟），格式与 stamp() 一致", () => {
  const prevOffset = process.env.TZ_OFFSET;
  const prevZone = process.env.SITE_TZ;
  try {
    delete process.env.SITE_TZ;
    process.env.TZ_OFFSET = "+08:00";
    for (const sec of [90, 30, 0]) {
      const s = format.stampSecondsAgo(sec);
      assert.match(s, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      const ms = format.parseStamp(s).getTime();
      assert.ok(Number.isFinite(ms));
      const elapsed = Date.now() - ms;
      // stamp 截断到秒 + 测试执行延迟：90s 窗口实际回退 90~93s（取整到分钟的旧实现是 120s）
      assert.ok(
        elapsed >= sec * 1000 && elapsed < sec * 1000 + 5_000,
        `stampSecondsAgo(${sec}) 实际回退 ${elapsed}ms，应与秒数一致`
      );
    }
  } finally {
    if (prevOffset === undefined) delete process.env.TZ_OFFSET;
    else process.env.TZ_OFFSET = prevOffset;
    if (prevZone === undefined) delete process.env.SITE_TZ;
    else process.env.SITE_TZ = prevZone;
  }
});

test("isWithinMergeWindow：90s 窗口 now-85s 在窗内 / now-95s 在窗外；30s 窗口 now-45s 在窗外", () => {
  const nowMs = Date.UTC(2026, 11, 31, 4, 0, 0);
  const ago = (sec: number) => format.stamp(new Date(nowMs - sec * 1000));

  assert.equal(policy.isWithinMergeWindow(ago(85), nowMs, 90), true);
  assert.equal(policy.isWithinMergeWindow(ago(90), nowMs, 90), true, "闭区间：恰满 90s 仍在窗内");
  assert.equal(policy.isWithinMergeWindow(ago(95), nowMs, 90), false);
  assert.equal(policy.isWithinMergeWindow(ago(29), nowMs, 30), true);
  assert.equal(policy.isWithinMergeWindow(ago(45), nowMs, 30), false);
  assert.equal(policy.isWithinMergeWindow(ago(0), nowMs, 0), false, "windowSec=0 表示关闭合并");
  assert.equal(policy.isWithinMergeWindow(ago(10), nowMs, -5), false);
  assert.equal(policy.isWithinMergeWindow("", nowMs, 90), false);
  assert.equal(policy.isWithinMergeWindow("not-a-date", nowMs, 90), false);
  // Validator 补测：未来时间戳（脏数据/时钟回拨）不属于「刚推送过」
  const future = format.stamp(new Date(nowMs + 3_600_000));
  assert.equal(
    policy.isWithinMergeWindow(future, nowMs, 90),
    false,
    "未来时间戳不能永久压制新推送"
  );

  const title = "维达抽纸好价";
  assert.equal(
    policy.findRecentSimilarPush(
      { id: 8, title, price: 20 },
      [{ id: 7, title, price: 20, created_at: ago(95) }],
      90,
      nowMs
    ),
    false,
    "带 created_at 且超出窗口不得合并"
  );
  assert.equal(
    policy.findRecentSimilarPush(
      { id: 8, title, price: 20 },
      [{ id: 7, title, price: 20, created_at: ago(85) }],
      90,
      nowMs
    ),
    true
  );
  assert.equal(
    policy.findRecentSimilarPush({ id: 8, title, price: 20 }, [{ id: 7, title, price: 20 }], 90),
    true,
    "不带 created_at 的旧调用（用户级合并缓存）保持兼容"
  );
});

test("dispatchPost 源码契约：通道级合并按秒回退，不再 Math.ceil 到分钟", () => {
  const dispatch = functionSource(read("src/lib/push.ts"), "export async function dispatchPost");
  assert.match(
    dispatch,
    /getRecentPushedPosts\(\s*channel\.id,\s*stampSecondsAgo\(policy\.mergeWindowSec\)\s*\)/,
    "since 必须用 stampSecondsAgo(policy.mergeWindowSec)"
  );
  assert.equal(dispatch.includes("stampMinutesAgo"), false);
  assert.equal(dispatch.includes("Math.ceil(policy.mergeWindowSec / 60)"), false);
});

/* ------------------------- 4. Web Push 部分失败明细 ------------------------- */

test("dispatchPost：Web Push 部分失败仍按 ok 记 sent，明细并入 ok 日志并输出 webpush_partial_failure 告警", async () => {
  await freshDb();
  const webpushChannelId = await db.insert(
    `INSERT INTO push_channels (user_id, name, type, config, enabled, fail_count, created_at)
     VALUES (0, ?, 'webpush', '{}', 1, 0, ?)`,
    ["测试 Web Push", format.stamp()]
  );
  const p256dh = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 1)]).toString("base64url");
  const auth = Buffer.alloc(16, 2).toString("base64url");
  for (const suffix of ["ok", "gone"]) {
    await db.run(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at)
       VALUES (0, ?, ?, ?, ?)`,
      [`https://fcm.googleapis.com/fcm/send/test-${suffix}`, p256dh, auth, format.stamp()]
    );
  }

  const vapid = webpush.generateVAPIDKeys();
  const envKeys = [
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "NEXT_PUBLIC_VAPID_PUBLIC_KEY",
    "VAPID_SUBJECT",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) savedEnv.set(key, process.env[key]);
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = "mailto:test@localhost";
  const savedSend = webpush.sendNotification;
  const attemptedEndpoints: string[] = [];
  webpush.sendNotification = async (sub: unknown) => {
    const endpoint = String((sub as { endpoint?: unknown }).endpoint ?? "");
    attemptedEndpoints.push(endpoint);
    if (endpoint.endsWith("gone")) {
      const err = new Error("push subscription gone") as Error & { statusCode?: number };
      err.statusCode = 410;
      throw err;
    }
    return { statusCode: 201, body: "", headers: {} };
  };

  try {
    const post = {
      id: 777,
      channel_id: channelId,
      title: "维达抽纸好价",
      content: "",
      image: "",
      source_name: "",
      source_url: "",
      author: "",
      platform: "京东",
      price: 20,
      coupon: "",
      status: "published",
      is_pinned: 0,
      is_ad: 0,
      hot: 0,
      pv: 0,
      published_at: "",
      created_at: "",
      channel_name: "呀呀",
      channel_prefix: "优惠券",
      channel_color: "",
      channel_slug: "yaya",
      comment_count: 0,
      clicks: 0,
    } as FeedPost;

    const { result, lines } = await captureWarn(() => push.dispatchPost(post));
    assert.deepEqual(result, { sent: 1, failed: 0 }, "有送达仍记 sent，语义不变");
    assert.equal(attemptedEndpoints.length, 2, "两个订阅都应尝试发送");

    const log = await db.one<{ status: string; detail: string; type: string }>(
      "SELECT status, detail, type FROM push_logs WHERE post_id = ? AND channel_id = ?",
      [post.id, webpushChannelId]
    );
    assert.ok(log, "部分成功必须写 ok 日志");
    assert.equal(log?.status, "ok");
    assert.equal(log?.type, "webpush");
    assert.ok((log?.detail.length ?? 999) <= 300, "detail 不得超过 logPush 的 300 字符截断");
    const detail = JSON.parse(log?.detail ?? "{}") as Record<string, unknown>;
    assert.equal(detail.delivered, 1);
    assert.equal(detail.attempted, 2);
    assert.equal(detail.failed, 1);
    assert.equal(detail.skipped, 0);
    assert.equal(detail.title, "[优惠券] 维达抽纸好价");
    assert.equal(typeof detail.push_channel_ms, "number");
    assert.ok((detail.push_channel_ms as number) >= 0);

    const warns = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter(
        (row): row is Record<string, unknown> => !!row && row.event === "webpush_partial_failure"
      );
    assert.equal(warns.length, 1, `应输出一条 webpush_partial_failure，实际：${lines.join(" | ")}`);
    assert.equal(warns[0].delivered, 1);
    assert.equal(warns[0].failed, 1);
    assert.equal(warns[0].attempted, 2);
    assert.equal(warns[0].skipped, 0);

    // 410 订阅仍按原逻辑精确删除，正常订阅保留
    const remaining = await db.all<{ endpoint: string }>("SELECT endpoint FROM push_subscriptions");
    assert.deepEqual(
      remaining.map((row) => row.endpoint),
      ["https://fcm.googleapis.com/fcm/send/test-ok"]
    );
  } finally {
    webpush.sendNotification = savedSend;
    for (const key of envKeys) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("push.ts 源码契约：Web Push 计数字段前置且保留 title / push_channel_ms，外通道 detail 不变", () => {
  const dispatch = functionSource(read("src/lib/push.ts"), "export async function dispatchPost");
  const anchors = [
    "delivered: webpushResult.delivered",
    "attempted: webpushResult.attempted",
    "failed: webpushResult.failed",
    "skipped: webpushResult.skipped",
    "title: payload.title",
    "push_channel_ms: ms",
    'event: "webpush_partial_failure"',
    "webpushResult.failed > 0",
    "{ title: payload.title, push_channel_ms: ms }",
  ];
  for (const anchor of anchors) {
    assert.ok(dispatch.includes(anchor), `dispatchPost 缺少 ${anchor}`);
  }
  const at = (s: string, from = 0) => dispatch.indexOf(s, from);
  const deliveredAt = at("delivered: webpushResult.delivered");
  const titleAt = at("title: payload.title");
  // 错误日志分支里也有 push_channel_ms: ms，这里只看 title 之后的 ok 日志分支
  const msAt = at("push_channel_ms: ms", titleAt);
  assert.ok(deliveredAt > 0 && titleAt > 0 && msAt > 0);
  assert.ok(
    deliveredAt < titleAt && titleAt < msAt,
    "计数字段必须前置在 title 之前，避免 300 字符截断切掉关键统计"
  );
  assert.ok(
    at("if (isSilentSkipResult(result)) continue;") < at("webpushResult.failed > 0") &&
      at("webpushResult.failed > 0") < at("sent++;"),
    "静默跳过 -> 部分失败告警 -> sent++ 的顺序不变"
  );

  // 300 字符上限的余量：最长标题（60 字 + 省略号）与四位计数仍不超限
  const longest = JSON.stringify({
    delivered: 9999,
    attempted: 9999,
    failed: 9999,
    skipped: 9999,
    title: `[优惠券] ${"测".repeat(60)}…`,
    push_channel_ms: 99999,
  });
  assert.ok(longest.length <= 300, `最长 Web Push ok 明细应 <=300 字符，实际 ${longest.length}`);
});

/* ------------------------- 5. runActiveSources dueOnly 接线 ------------------------- */

test("runActiveSources 源码契约：dueOnly=true 走 selectDueSources(respectInterval)，未传保持旧过滤", () => {
  const src = read("src/lib/ingest.ts");
  assert.match(src, /import \{ selectDueSources \} from "\.\/schedule-policy\.ts";/);
  const fn = functionSource(src, "export async function runActiveSources");
  assert.match(fn, /dueOnly\?: boolean/);
  assert.match(fn, /opts\.dueOnly\s*\?\s*selectDueSources\(allSources, Date\.now\(\), \{/);
  assert.match(fn, /urlIncludes: opts\.urlIncludes/);
  assert.match(fn, /excludeUrlIncludes: opts\.excludeUrlIncludes/);
  assert.match(fn, /respectInterval: true/);
  assert.match(fn, /if \(!s\.is_active\) return false;/, "未传 dueOnly 时保留原有过滤逻辑");
});
