import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import {
  resolveQmsgConfig,
  formatQmsgTitle,
  sendQmsgGroup,
  resolveOnebotConfig,
  buildLowPriceMessage,
  buildLowPriceContentMessage,
  LOW_PRICE_CONTENT_MAX_CHARS,
  buildDiscountMessage,
  buildDiscountDigestMessage,
  sendOnebotGroup,
  lowPriceDigestSentKey,
} from "../src/lib/qq-notify.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";
import {
  napcatQrPath,
  readNapcatQr,
  parseOneBotStatus,
  parseOneBotLoginInfo,
  fetchNapcatStatus,
} from "../src/lib/napcat-admin.ts";

type SentBody = { msg?: string; group?: string };
type FetchCall = { url: string; method?: string; body: SentBody };

function stubFetch(respond: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const options = (init ?? {}) as { method?: string; body?: string };
    let body: SentBody = {};
    try {
      body = JSON.parse(options.body ?? "{}") as SentBody;
    } catch {
      body = {};
    }
    const call = { url: String(input), method: options.method, body };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("QMSG 配置：合法 key/群号与 https 默认端点", () => {
  assert.deepEqual(resolveQmsgConfig({ QMSG_KEY: " abc ", QMSG_GROUP: "1070858812" }), {
    key: "abc",
    group: "1070858812",
    apiBase: "https://qmsg.zendee.cn",
  });
  assert.equal(
    resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: "1070858812" })?.apiBase,
    "https://qmsg.zendee.cn"
  );
});

test("QMSG 配置：缺项、非法群号、明文 http 与带凭证的 base 一律拒绝", () => {
  assert.equal(resolveQmsgConfig({}), null);
  assert.equal(resolveQmsgConfig({ QMSG_KEY: "abc" }), null);
  assert.equal(resolveQmsgConfig({ QMSG_GROUP: "1070858812" }), null);
  for (const group of ["", "0123456789", "1234", "1234567890123", "abcdefghij"]) {
    assert.equal(resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: group }), null, group);
  }
  for (const apiBase of [
    "http://qmsg.zendee.cn",
    "https://user:pass@qmsg.zendee.cn",
    "https://qmsg.zendee.cn/?a=1",
    "https://qmsg.zendee.cn/#x",
    "not-a-url",
    "https://evil.example.com",
  ]) {
    assert.equal(
      resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: "1070858812", QMSG_API_BASE: apiBase }),
      null,
      apiBase
    );
  }
});

test("标题清洗：URL、IPv4、长数字与控制字符必须清掉，Qmsg 整条拒收这些", () => {
  assert.equal(formatQmsgTitle("好货 https://x.cn/go?a=1 19.99 元"), "好货 19.99 元");
  assert.equal(formatQmsgTitle("地址 1.2.3.4 已就绪"), "地址 已就绪");
  assert.equal(formatQmsgTitle("订单 123456789 已出"), "订单 已出");
  assert.equal(formatQmsgTitle("换行\n制表\t压缩"), "换行 制表 压缩");
  assert.equal(formatQmsgTitle(""), "");
  assert.equal(Array.from(formatQmsgTitle("好".repeat(300))).length, 200);
});

test("发送：POST JSON 的 URL/body 形状正确，success + msgId 才算成功", async () => {
  const { calls, restore } = stubFetch(() => jsonResponse({ success: true, code: 0, data: 42 }));
  try {
    const result = await sendQmsgGroup("线报局今日最划算：好货", {
      key: "my-key",
      group: "1070858812",
      apiBase: "https://qmsg.zendee.cn",
    });
    assert.deepEqual(result, { ok: true, msgId: 42 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://qmsg.zendee.cn/v3/jsend/my-key");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { msg: "线报局今日最划算：好货", group: "1070858812" });
  } finally {
    restore();
  }
});

test("发送失败：HTTP 错误、success=false、无效 msgId、非 JSON 都返回 error", async () => {
  const cases: Array<[() => Response, RegExp]> = [
    [() => jsonResponse({ success: true, data: 1 }, 500), /HTTP 500/],
    [() => jsonResponse({ success: false, code: 500, data: null }), /code=500/],
    [() => jsonResponse({ success: true, data: 0 }), /msgId/],
    [() => new Response("not json", { status: 200 }), /JSON/],
  ];
  for (const [respond, expected] of cases) {
    const { restore } = stubFetch(respond);
    try {
      const result = await sendQmsgGroup("好货", {
        key: "k",
        group: "1070858812",
        apiBase: "https://qmsg.zendee.cn",
      });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", expected);
    } finally {
      restore();
    }
  }
});

test("发送异常：错误信息脱敏，绝不回传含 key 的 URL", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("failed https://qmsg.zendee.cn/v3/jsend/SECRET_KEY");
  }) as unknown as typeof fetch;
  try {
    const result = await sendQmsgGroup("好货", {
      key: "SECRET_KEY",
      group: "1070858812",
      apiBase: "https://qmsg.zendee.cn",
    });
    assert.equal(result.ok, false);
    assert.ok(!(result.error ?? "").includes("SECRET_KEY"));
  } finally {
    globalThis.fetch = original;
  }
});

test("Node 22 AbortSignal.timeout 的 TimeoutError 归入「请求超时或已取消」，而非「发送异常」", async () => {
  // 用 1ms 真超时产生 Node 22 的 DOMException('TimeoutError')，不是手造 AbortError。
  // AbortSignal.timeout 的定时器是 unref 的，必须有 ref 的保活定时器才能等到 abort 事件。
  const shortTimeout = async (): Promise<Response> => {
    const keepAlive = setTimeout(() => {}, 50);
    try {
      const signal = AbortSignal.timeout(1);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      assert.equal(signal.reason.name, "TimeoutError");
      assert.ok(signal.reason instanceof Error);
      throw signal.reason;
    } finally {
      clearTimeout(keepAlive);
    }
  };
  const qmsgStub = stubFetch(shortTimeout);
  const onebotStub = stubFetch(shortTimeout);
  try {
    const qmsg = await sendQmsgGroup("好货", {
      key: "SECRET_KEY",
      group: "1070858812",
      apiBase: "https://qmsg.zendee.cn",
    });
    assert.deepEqual(qmsg, { ok: false, error: "请求超时或已取消" });

    const onebot = await sendOnebotGroup("好货", {
      apiBase: "http://host.docker.internal:5700",
      token: "TOP_SECRET",
      groupId: "1070858812",
    });
    assert.deepEqual(onebot, { ok: false, error: "请求超时或已取消" });
  } finally {
    qmsgStub.restore();
    onebotStub.restore();
  }
});

test("OneBot 配置：默认宿主网关、群号校验与 http 白名单", () => {
  assert.deepEqual(resolveOnebotConfig({ ONEBOT_GROUP_ID: "1070858812" }), {
    apiBase: "http://host.docker.internal:5700",
    token: "",
    groupId: "1070858812",
  });
  assert.deepEqual(
    resolveOnebotConfig({
      ONEBOT_GROUP_ID: "1070858812",
      ONEBOT_TOKEN: "  secret  ",
      ONEBOT_API_BASE: "https://bot.example.com/onebot/",
    }),
    { apiBase: "https://bot.example.com/onebot", token: "secret", groupId: "1070858812" }
  );
  assert.equal(resolveOnebotConfig({ ONEBOT_GROUP_ID: "0123456789" }), null);
  assert.equal(resolveOnebotConfig({ ONEBOT_GROUP_ID: "1234" }), null);
  assert.equal(
    resolveOnebotConfig({
      ONEBOT_GROUP_ID: "1070858812",
      ONEBOT_API_BASE: "http://evil.example.com",
    }),
    null
  );
  assert.equal(
    resolveOnebotConfig({
      ONEBOT_GROUP_ID: "1070858812",
      ONEBOT_API_BASE: "https://u:p@bot.example.com",
    }),
    null
  );
  assert.equal(
    resolveOnebotConfig({ ONEBOT_GROUP_ID: "1070858812", ONEBOT_API_BASE: "http://127.0.0.1:5700" })
      ?.apiBase,
    "http://127.0.0.1:5700"
  );
});

test("最低价消息：标题清洗 + 原样推广链（/go/），绝不 URL 编码破坏链接", () => {
  const msg = buildLowPriceMessage("  好货\n 限时 ", "https://xianbaoju.com", 297458);
  assert.equal(msg, "线报局今日最低价：好货 限时\nhttps://xianbaoju.com/go/297458");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com/", 1).endsWith("/go/1"), true);
  assert.equal(buildLowPriceMessage("   ", "https://xianbaoju.com", 1), "");
  assert.equal(buildLowPriceMessage("好货", "javascript:alert(1)", 1), "");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com", 0), "");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com", -1), "");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com", 1.5), "");
  assert.ok(
    !buildLowPriceMessage("好".repeat(300), "https://xianbaoju.com", 1).includes("好".repeat(201))
  );

  // 2026-12-31 人类授权改版：传入正安全整数 postId 时末尾追加原文链接行；不传时保持旧两段式。
  assert.equal(
    buildLowPriceMessage("好货", "https://xianbaoju.com", 297458, 661691),
    "线报局今日最低价：好货\nhttps://xianbaoju.com/go/297458\n原文链接 https://xianbaoju.com/p/661691"
  );
  assert.equal(
    buildLowPriceMessage("好货", "https://xianbaoju.com/", 1, 661691).endsWith(
      "/go/1\n原文链接 https://xianbaoju.com/p/661691"
    ),
    true
  );
});

test("最低价正文模式：链接文字标签化（平台+动作）、原文链接行与 fail-closed 边界", () => {
  const site = "https://xianbaoju.com";

  // ① 2026-12-31 二次授权改版：用户实例（帖子 663167）逐字复刻，链接全部标签化
  const prodContent = [
    "0.01💰卡布湿巾",
    "1️⃣跳京东app停留有无门槛🧧",
    "https://u.jd.com/tvKC5zE",
    "2️⃣跳京东app冷4.9-4卷‼",
    "https://prodev.m.jd.com/union/mall/promoteUnionLink?actId=1",
    "3️⃣拍",
    "https://shop.sc.weibo.com/h5/goods/index?iid=123",
    "4️⃣凑",
    "https://shop.sc.weibo.com/h5/goods/index?iid=456",
  ].join("\n");
  const prodMsg = buildLowPriceContentMessage(prodContent, site, 663167);
  assert.equal(
    prodMsg,
    [
      "0.01💰卡布湿巾",
      "1️⃣跳京东app停留有无门槛🧧",
      "前往京东领券",
      "2️⃣跳京东app冷4.9-4卷‼",
      "前往京东领券",
      "3️⃣拍",
      "前往京东下单",
      "4️⃣凑",
      "前往京东凑单",
      "原文链接 https://xianbaoju.com/p/663167",
    ].join("\n")
  );
  // 除末尾「原文链接」行外，整条消息不含任何 http(s) URL
  assert.doesNotMatch(prodMsg.split("\n").slice(0, -1).join("\n"), /https?:\/\//i);

  // ② 淘宝/拼多多 host 映射各一例
  assert.equal(
    buildLowPriceContentMessage("领券\nhttps://s.click.taobao.com/abc", site, 1),
    "领券\n前往淘宝领券\n原文链接 https://xianbaoju.com/p/1"
  );
  assert.equal(
    buildLowPriceContentMessage("下单\nhttps://mobile.yangkeduo.com/goods.html?id=1", site, 2),
    "下单\n前往拼多多下单\n原文链接 https://xianbaoju.com/p/2"
  );

  // ③ shop.sc.weibo.com（微博商城活动商品）按用户 2026-12-31 指定按京东处理
  assert.equal(
    buildLowPriceContentMessage("拍\nhttps://shop.sc.weibo.com/h5/goods/index?iid=1", site, 3),
    "拍\n前往京东下单\n原文链接 https://xianbaoju.com/p/3"
  );

  // ④ 未知 host → 无平台词，仅动作词
  assert.equal(
    buildLowPriceContentMessage("拍\nhttps://example.com/x", site, 4),
    "拍\n前往下单\n原文链接 https://xianbaoju.com/p/4"
  );

  // ⑤ 动作优先级：凑 > 拍/买/购 > 券/领/红包
  assert.equal(
    buildLowPriceContentMessage("凑单拍下领券\nhttps://u.jd.com/a", site, 5).split("\n")[1],
    "前往京东凑单"
  );
  assert.equal(
    buildLowPriceContentMessage("拍下领券\nhttps://u.jd.com/a", site, 5).split("\n")[1],
    "前往京东下单"
  );
  assert.equal(
    buildLowPriceContentMessage("领券\nhttps://u.jd.com/a", site, 5).split("\n")[1],
    "前往京东领券"
  );

  // ⑥ 无上文（URL 行在正文最前）→ 打开
  assert.equal(
    buildLowPriceContentMessage("https://u.jd.com/a", site, 6),
    "前往京东打开\n原文链接 https://xianbaoju.com/p/6"
  );

  // ⑦ fail-closed：URL 解析失败原样保留 → 整条返回 ""，绝不发半标签半裸长链的混合消息
  assert.equal(buildLowPriceContentMessage("领券\nhttps://", site, 7), "");
  assert.equal(buildLowPriceContentMessage("领券\nhttps://[::bad", site, 7), "");

  // ⑧ 连续空行折叠为 1 行；行内文字（含「卡布星空…湿巾」正文）原样保留
  assert.equal(
    buildLowPriceContentMessage(
      "卡布星空城堡婴儿加厚湿巾\n\n\n拍\nhttps://shop.sc.weibo.com/h5/goods?iid=1",
      site,
      8
    ),
    "卡布星空城堡婴儿加厚湿巾\n\n拍\n前往京东下单\n原文链接 https://xianbaoju.com/p/8"
  );
  // 行内混排：URL 替换为标签，前后文字保留，动作取本行文字部分
  assert.equal(
    buildLowPriceContentMessage("看 https://u.jd.com/a 拍下", site, 8).split("\n")[0],
    "看 前往京东下单 拍下"
  );

  // ⑪ URL 后紧贴中文：URL 字符集收紧为纯 ASCII，在第一个非 ASCII 字符处截断，
  // 紧贴中文按正文文字保留（历史正则会把它吞进 URL 静默删除）
  {
    const msg = buildLowPriceContentMessage("领券\nhttps://u.jd.com/tSMQvga立即抢", site, 9);
    assert.ok(msg.includes("前往京东领券"), msg);
    assert.ok(msg.includes("立即抢"), msg);
  }

  // ⑫ 含非 ASCII path 的 URL：在「路」处截断为 https://example.com/（host 不变，
  // 解析成功且无平台词 → 「前往打开」），截断后的「路径」按普通文字保留在行内，
  // 不并入标签也不触发 fail-closed；消息除原文链接行外无 http(s):// 未处理残留。
  assert.equal(
    buildLowPriceContentMessage("https://example.com/路径", site, 10),
    "前往打开路径\n原文链接 https://xianbaoju.com/p/10"
  );

  // ⑨ 边界：空/纯空白 content、超 1000 码点、postId 与 siteUrl 非法仍返回 ""
  assert.equal(buildLowPriceContentMessage("", site, 1), "");
  assert.equal(buildLowPriceContentMessage("   \n\t ", site, 1), "");
  assert.equal(buildLowPriceContentMessage(undefined as never, site, 1), "");
  assert.equal(buildLowPriceContentMessage("好".repeat(1001), site, 1), "");
  assert.notEqual(buildLowPriceContentMessage("好".repeat(1000), site, 1).includes("/p/1"), false);
  assert.equal(LOW_PRICE_CONTENT_MAX_CHARS, 1000);
  for (const pid of [0, -1, 1.5, NaN]) {
    assert.equal(buildLowPriceContentMessage("好货", site, pid), "", String(pid));
  }
  for (const badSite of [
    "javascript:alert(1)",
    "https://xianbaoju.com/?a=1",
    "https://xianbaoju.com/#x",
    "https://xianbaoju.com/a b",
    "https://xianbaoju.com\n/x",
    "not-a-url",
  ]) {
    assert.equal(buildLowPriceContentMessage("好货", badSite, 1), "", badSite);
  }

  // ⑩ \r\n / \r 归一为 \n，除 \n 外的控制字符删除；站点尾斜杠归一
  assert.equal(
    buildLowPriceContentMessage("第一行\r\n第二行\r第三\u0008行", `${site}///`, 2),
    "第一行\n第二行\n第三行\n原文链接 https://xianbaoju.com/p/2"
  );
});

test("最划算消息：标题清洗、空标题与按码点截断", () => {
  assert.equal(buildDiscountMessage("  好货\n 限时 "), "线报局今日最划算：好货 限时");
  assert.equal(buildDiscountMessage(""), "");
  assert.equal(buildDiscountMessage("   "), "");

  const long = buildDiscountMessage("好".repeat(300));
  assert.equal(Array.from(long).length, "线报局今日最划算：".length + 200);
  assert.ok(!long.includes("好".repeat(201)));

  const dirty = buildDiscountMessage("好货 https://x.cn/go?a=1 地址 1.2.3.4 订单 123456789 元");
  assert.equal(dirty, "线报局今日最划算：好货 地址 订单 元");
  assert.ok(!dirty.includes("https://x.cn"));
  assert.ok(!dirty.includes("1.2.3.4"));
  assert.ok(!dirty.includes("123456789"));
});

test("OneBot 发送：POST 形状、auto_escape、Bearer 与成功判定", async () => {
  const original = globalThis.fetch;
  let url = "";
  let init: { method?: string; headers?: Record<string, string>; body?: string } = {};
  globalThis.fetch = (async (input: unknown, options?: unknown) => {
    url = String(input);
    init = (options ?? {}) as typeof init;
    return jsonResponse({ status: "ok", retcode: 0, data: { message_id: 77 } });
  }) as unknown as typeof fetch;
  try {
    const cfg = { apiBase: "https://bot.example.com", token: "TOP_SECRET", groupId: "1070858812" };
    const result = await sendOnebotGroup("线报局今日最低价：好货\nhttps://xianbaoju.com/go/1", cfg);
    assert.deepEqual(result, { ok: true, messageId: 77 });
    assert.equal(url, "https://bot.example.com/send_group_msg");
    assert.equal(init.method, "POST");
    assert.equal(init.headers?.Authorization, "Bearer TOP_SECRET");
    assert.deepEqual(JSON.parse(init.body ?? "{}"), {
      group_id: 1070858812,
      message: "线报局今日最低价：好货\nhttps://xianbaoju.com/go/1",
      auto_escape: true,
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("OneBot 发送失败：retcode/status/msgId/网络错误都脱敏", async () => {
  const cfg = {
    apiBase: "http://host.docker.internal:5700",
    token: "TOP_SECRET",
    groupId: "1070858812",
  };
  const cases: Array<[() => Response, RegExp]> = [
    [() => jsonResponse({ status: "failed", retcode: 100, data: null }), /retcode=100/],
    [() => jsonResponse({ status: "ok", retcode: 0, data: { message_id: 0 } }), /message_id/],
    [() => jsonResponse({ status: "ok", retcode: 0, data: null }, 500), /HTTP 500/],
    [() => new Response("x", { status: 200 }), /JSON/],
  ];
  for (const [respond, expected] of cases) {
    const { restore } = stubFetch(respond);
    try {
      const result = await sendOnebotGroup("好货", cfg);
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", expected);
      assert.ok(!(result.error ?? "").includes("TOP_SECRET"));
    } finally {
      restore();
    }
  }
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("failed https://bot.example.com/send_group_msg?token=TOP_SECRET");
  }) as unknown as typeof fetch;
  try {
    const result = await sendOnebotGroup("好货", cfg);
    assert.equal(result.ok, false);
    assert.ok(!(result.error ?? "").includes("TOP_SECRET"));
  } finally {
    globalThis.fetch = original;
  }
});

test("最低价幂等键按触发源隔离，避免手动真发吞掉定时任务", () => {
  const date = "2026-12-05";
  const cronKey = lowPriceDigestSentKey(date);
  const manualKey = lowPriceDigestSentKey(date, "manual");
  assert.equal(cronKey, "low_price_digest:sent:cron:2026-12-05");
  assert.equal(manualKey, "low_price_digest:sent:manual:2026-12-05");
  assert.notEqual(cronKey, manualKey);
});

test("最低价日报：只发可结算推广链，手动真发不占用 cron 当日幂等键", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "xbj-low-price-"));
  const dbPath = join(tmp, "zhxb.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE channels (id INTEGER PRIMARY KEY);
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      channel_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      coupon TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      price_flag TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      published_at TEXT NOT NULL,
      expires_at TEXT NOT NULL DEFAULT '',
      expiry_confidence INTEGER NOT NULL DEFAULT 0,
      invalid_score INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      raw_url TEXT NOT NULL DEFAULT '',
      target_url TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      is_broken INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO channels (id) VALUES (1)").run();
  // 2026-12-31 二次授权改版：内容链接一律文字标签化，仅保留原文链接行（原断言为 raw→/go 替换版）。
  // 夹具帖子带 content（含 u.jd.com 与 shop.sc.weibo.com 多步正文）→ 走正文模式：链接全部标签化。
  db.prepare(
    `INSERT INTO posts
       (id, channel_id, title, content, price, status, published_at)
     VALUES (319370, 1, '测试好货', ?, 0.01, 'published', ?)`
  ).run(
    [
      "0.01💰测试好货",
      "1️⃣京东领券",
      "https://u.jd.com/testE2E",
      "2️⃣京东下单",
      "https://shop.sc.weibo.com/h5/goods/index?iid=e2e",
    ].join("\n"),
    stampMinutesAgo(5)
  );
  // 日报只送已成功转链的链接：没有 provider 行时必须跳过，所以验收数据要带一条京东推广链。
  db.prepare(
    `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
     VALUES (5001, 319370, 'https://item.jd.com/1.html', 'https://u.jd.com/abc', '京东', 'jd')`
  ).run();

  const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const cronKey = lowPriceDigestSentKey(date, "cron");
  const manualKey = lowPriceDigestSentKey(date, "manual");
  const legacyKey = `low_price_digest:sent:${date}`;
  let sendCount = 0;
  const messages: string[] = [];
  const server = createServer((req, res) => {
    sendCount += 1;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        messages.push(String(JSON.parse(body).message ?? ""));
      } catch {
        messages.push("");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 1000 + sendCount } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 OneBot stub 未拿到端口");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const runDigest = (digestSource: string) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "deploy/low-price-digest/send-low-price-digest.mjs"],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            DB_PATH: dbPath,
            SITE_URL: "https://xianbaoju.com",
            ONEBOT_API_BASE: `http://127.0.0.1:${address.port}`,
            ONEBOT_GROUP_ID: "1070858812",
            ONEBOT_TOKEN: "TOP_SECRET",
            DIGEST_SOURCE: digestSource,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (out += chunk));
      child.stderr?.on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
  const hasKey = (key: string) =>
    db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(key) !== undefined;

  try {
    const manual = await runDigest("manual");
    assert.equal(manual.code, 0, manual.out);
    assert.match(manual.out, /source=manual/);
    assert.equal(sendCount, 1);
    // 2026-12-31 二次授权改版：内容链接一律文字标签化，仅保留原文链接行（原断言为 raw→/go 替换版）。
    assert.equal(
      messages[0],
      [
        "0.01💰测试好货",
        "1️⃣京东领券",
        "前往京东领券",
        "2️⃣京东下单",
        "前往京东下单",
        "原文链接 https://xianbaoju.com/p/319370",
      ].join("\n")
    );
    assert.doesNotMatch(messages[0].split("\n").slice(0, -1).join("\n"), /https?:\/\//i);
    assert.match(manual.out, /linkId=5001/);
    assert.equal(hasKey(manualKey), true);
    assert.equal(hasKey(cronKey), false);
    assert.equal(hasKey(legacyKey), false);

    const cron = await runDigest("cron");
    assert.equal(cron.code, 0, cron.out);
    assert.match(cron.out, /source=cron/);
    assert.equal(sendCount, 2);
    assert.equal(hasKey(cronKey), true);

    const repeated = await runDigest("cron");
    assert.equal(repeated.code, 0, repeated.out);
    assert.match(repeated.out, /今日已发送/);
    assert.equal(sendCount, 2);
    assert.ok(!`${manual.out}${cron.out}${repeated.out}`.includes("TOP_SECRET"));
  } finally {
    db.close();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("最低价日报：content 为空时回落旧两段式，末尾仍带原文链接行", async () => {
  // 2026-12-31 人类授权改版：fallback 路径 = 标题两段式 + 原文链接行。
  const tmp = mkdtempSync(join(tmpdir(), "xbj-low-price-fb-"));
  const dbPath = join(tmp, "zhxb.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE channels (id INTEGER PRIMARY KEY);
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      channel_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      coupon TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      price_flag TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      published_at TEXT NOT NULL,
      expires_at TEXT NOT NULL DEFAULT '',
      expiry_confidence INTEGER NOT NULL DEFAULT 0,
      invalid_score INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      raw_url TEXT NOT NULL DEFAULT '',
      target_url TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      is_broken INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO channels (id) VALUES (1)").run();
  db.prepare(
    `INSERT INTO posts
       (id, channel_id, title, price, status, published_at)
     VALUES (319370, 1, '测试好货', 0.01, 'published', ?)`
  ).run(stampMinutesAgo(5));
  db.prepare(
    `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
     VALUES (5001, 319370, 'https://item.jd.com/1.html', 'https://u.jd.com/abc', '京东', 'jd')`
  ).run();

  const messages: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        messages.push(String(JSON.parse(body).message ?? ""));
      } catch {
        messages.push("");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 6001 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 OneBot stub 未拿到端口");
  const root = fileURLToPath(new URL("..", import.meta.url));

  try {
    const out = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "deploy/low-price-digest/send-low-price-digest.mjs"],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            DB_PATH: dbPath,
            SITE_URL: "https://xianbaoju.com",
            ONEBOT_API_BASE: `http://127.0.0.1:${address.port}`,
            ONEBOT_GROUP_ID: "1070858812",
            ONEBOT_TOKEN: "TOP_SECRET",
            DIGEST_SOURCE: "manual",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let text = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (text += chunk));
      child.stderr?.on("data", (chunk: string) => (text += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out: text }));
    });
    assert.equal(out.code, 0, out.out);
    assert.equal(messages.length, 1);
    assert.equal(
      messages[0],
      "线报局今日最低价：测试好货\nhttps://xianbaoju.com/go/5001\n原文链接 https://xianbaoju.com/p/319370"
    );
  } finally {
    db.close();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("最低价日报：没有可结算推广链时跳过，不退发详情页链接", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "xbj-low-price-"));
  const dbPath = join(tmp, "zhxb.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE channels (id INTEGER PRIMARY KEY);
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      channel_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      coupon TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      price_flag TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      published_at TEXT NOT NULL,
      expires_at TEXT NOT NULL DEFAULT '',
      expiry_confidence INTEGER NOT NULL DEFAULT 0,
      invalid_score INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      raw_url TEXT NOT NULL DEFAULT '',
      target_url TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      is_broken INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO channels (id) VALUES (1)").run();
  db.prepare(
    `INSERT INTO posts
       (id, channel_id, title, price, status, published_at)
     VALUES (319371, 1, '只有原链的好货', 0.01, 'published', ?)`
  ).run(stampMinutesAgo(5));
  // provider 为空＝采集来的原链，不能算「成功转链」。
  db.prepare(
    `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
     VALUES (5002, 319371, 'https://item.jd.com/2.html', 'https://item.jd.com/2.html', '原链', '')`
  ).run();

  const root = fileURLToPath(new URL("..", import.meta.url));
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "deploy/low-price-digest/send-low-price-digest.mjs"],
      {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS: "",
          DB_PATH: dbPath,
          SITE_URL: "https://xianbaoju.com",
          ONEBOT_API_BASE: "http://127.0.0.1:9",
          ONEBOT_GROUP_ID: "1070858812",
          ONEBOT_TOKEN: "",
          DIGEST_SOURCE: "manual",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let text = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (text += chunk));
    child.stderr?.on("data", (chunk: string) => (text += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });

  try {
    assert.match(out, /可结算推广链/);
    assert.match(out, /不发站内详情页链接/);
    assert.ok(!out.includes("https://xianbaoju.com/p/"));
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("最划算日报：Qmsg/OneBot 回退、缺配置、dry-run 与当日幂等（fetch stub）", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const stubUrl = new URL("./fixtures/qq-digest-fetch-stub.mjs", import.meta.url).href;
  const shanghaiDate = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const sentKey = `discount_digest:sent:${shanghaiDate}`;
  type DbHandle = InstanceType<typeof Database>;
  type StubCall = { channel: string; urlPath: string };
  type EnvOverrides = {
    qmsg?: boolean;
    qmsgMode?: "ok" | "fail";
    onebot?: boolean;
    onebotMode?: "ok" | "fail";
  };

  const prepare = () => {
    const tmp = mkdtempSync(join(tmpdir(), "xbj-discount-stub-"));
    const dbPath = join(tmp, "zhxb.db");
    const logPath = join(tmp, "fetch-stub.jsonl");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY);
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY,
        channel_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        coupon TEXT NOT NULL DEFAULT '',
        price REAL NOT NULL,
        price_flag TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        published_at TEXT NOT NULL,
        expires_at TEXT NOT NULL DEFAULT '',
        expiry_confidence INTEGER NOT NULL DEFAULT 0,
        invalid_score INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE post_links (
        id INTEGER PRIMARY KEY,
        post_id INTEGER NOT NULL,
        raw_url TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        clicks INTEGER NOT NULL DEFAULT 0,
        is_broken INTEGER NOT NULL DEFAULT 0,
        provider TEXT NOT NULL DEFAULT ''
      );
    `);
    db.prepare("INSERT INTO channels (id) VALUES (1)").run();
    db.prepare(
      `INSERT INTO posts
         (id, channel_id, title, price, status, published_at)
       VALUES (400001, 1, ?, 99, 'published', ?)`
    ).run("测试好货 原价199 到手99", stampMinutesAgo(5));
    db.prepare(
      `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
       VALUES (6001, 400001, 'https://item.tb.com/1.html', 'https://s.tb.cn/abc', '淘宝', 'tb')`
    ).run();
    return { tmp, dbPath, logPath, db };
  };

  const calls = (logPath: string): StubCall[] => {
    try {
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as StubCall);
    } catch {
      return [];
    }
  };

  const meta = (db: DbHandle) => {
    const row = db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(sentKey) as
      { v: string } | undefined;
    return row ? (JSON.parse(row.v) as Record<string, unknown>) : undefined;
  };

  const metaCount = (db: DbHandle) =>
    (db.prepare("SELECT COUNT(*) AS n FROM channels_meta").get() as { n: number }).n;

  const assertNoSecret = (out: string) => assert.ok(!out.includes("TOP_SECRET"), out);

  const run = (
    dbPath: string,
    logPath: string,
    { qmsg = false, qmsgMode = "ok", onebot = false, onebotMode = "ok" }: EnvOverrides = {},
    args: string[] = []
  ) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import",
          stubUrl,
          "deploy/discount-digest/send-discount-digest.mjs",
          ...args,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            DB_PATH: dbPath,
            QMSG_KEY: qmsg ? "test-key" : "",
            QMSG_GROUP: qmsg ? "1070858812" : "",
            ONEBOT_API_BASE: onebot ? "http://127.0.0.1:5700" : "",
            ONEBOT_GROUP_ID: onebot ? "1070858812" : "",
            ONEBOT_TOKEN: onebot ? "TOP_SECRET" : "",
            QMSG_STUB_MODE: qmsgMode,
            ONEBOT_STUB_MODE: onebotMode,
            FETCH_STUB_LOG: logPath,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (out += chunk));
      child.stderr?.on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });

  // ① Qmsg 成功：只调 Qmsg，幂等键记 qmsg/msgId。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath, { qmsg: true, qmsgMode: "ok" });
      assert.equal(result.code, 0, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), [{ channel: "qmsg", urlPath: "/v3/jsend/" }]);
      const value = meta(db);
      assert.equal(value?.channel, "qmsg");
      assert.equal(value?.msgId, 4242);
      assert.equal(value?.messageId, undefined);
      assert.match(result.out, /channel=qmsg/);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ② Qmsg 业务失败：回退 OneBot，幂等键记 onebot/messageId。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath, {
        qmsg: true,
        qmsgMode: "fail",
        onebot: true,
        onebotMode: "ok",
      });
      assert.equal(result.code, 0, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), [
        { channel: "qmsg", urlPath: "/v3/jsend/" },
        { channel: "onebot", urlPath: "/send_group_msg" },
      ]);
      const value = meta(db);
      assert.equal(value?.channel, "onebot");
      assert.equal(value?.messageId, 9001);
      assert.equal(value?.msgId, undefined);
      assert.match(result.out, /channel=onebot/);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ③ 只有 OneBot 配置：不发 Qmsg。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath, { onebot: true, onebotMode: "ok" });
      assert.equal(result.code, 0, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), [{ channel: "onebot", urlPath: "/send_group_msg" }]);
      assert.equal(meta(db)?.channel, "onebot");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ④ 双通道都返回业务失败：退出码 1，且不写幂等。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath, {
        qmsg: true,
        qmsgMode: "fail",
        onebot: true,
        onebotMode: "fail",
      });
      assert.equal(result.code, 1, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), [
        { channel: "qmsg", urlPath: "/v3/jsend/" },
        { channel: "onebot", urlPath: "/send_group_msg" },
      ]);
      assert.equal(metaCount(db), 0);
      assert.equal(meta(db), undefined);
      assert.match(result.out, /Qmsg 与 OneBot 均发送失败/);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ⑤ 双通道配置均缺失：退出码 2，不发请求、不写幂等。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath);
      assert.equal(result.code, 2, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), []);
      assert.equal(metaCount(db), 0);
      assert.match(result.out, /均不可用/);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ⑥ 无凭证 + --dry-run：选品成功但不发请求、不写幂等。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const result = await run(dbPath, logPath, {}, ["--dry-run"]);
      assert.equal(result.code, 0, result.out);
      assertNoSecret(result.out);
      assert.deepEqual(calls(logPath), []);
      assert.equal(metaCount(db), 0);
      assert.match(result.out, /mode=DRY-RUN/);
      assert.match(result.out, /未发送，未写幂等标记/);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ⑦ 同 DB 同配置重跑：当日已发送，stub 不再被调用。
  {
    const { tmp, dbPath, logPath, db } = prepare();
    try {
      const first = await run(dbPath, logPath, { qmsg: true, qmsgMode: "ok" });
      assert.equal(first.code, 0, first.out);
      assertNoSecret(first.out);
      const before = calls(logPath);
      assert.deepEqual(before, [{ channel: "qmsg", urlPath: "/v3/jsend/" }]);

      const second = await run(dbPath, logPath, { qmsg: true, qmsgMode: "ok" });
      assert.equal(second.code, 0, second.out);
      assertNoSecret(second.out);
      assert.match(second.out, /今日已发送/);
      assert.deepEqual(calls(logPath), before);
      assert.equal(metaCount(db), 1);
      assert.equal(meta(db)?.channel, "qmsg");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

type NapcatFetchCall = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  cache?: string;
  hasSignal: boolean;
};

function stubNapcatFetch(respond: (call: { url: string }) => Response | Promise<Response>): {
  calls: NapcatFetchCall[];
  fetchImpl: typeof fetch;
} {
  const calls: NapcatFetchCall[] = [];
  const fetchImpl = (async (input: unknown, init?: unknown) => {
    const options = (init ?? {}) as {
      method?: string;
      headers?: Record<string, string>;
      cache?: string;
      signal?: unknown;
    };
    const url = String(input);
    calls.push({
      url,
      method: options.method,
      headers: options.headers,
      cache: options.cache,
      hasSignal: options.signal instanceof AbortSignal,
    });
    return respond({ url });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("NapCat 二维码路径：默认容器只读挂载路径与 env 覆盖", () => {
  const previous = process.env.NAPCAT_QR_PATH;
  delete process.env.NAPCAT_QR_PATH;
  try {
    assert.equal(napcatQrPath(), "/app/napcat-cache/qrcode.png");
  } finally {
    if (previous !== undefined) process.env.NAPCAT_QR_PATH = previous;
  }
  assert.equal(napcatQrPath({}), "/app/napcat-cache/qrcode.png");
  assert.equal(napcatQrPath({ NAPCAT_QR_PATH: "   " }), "/app/napcat-cache/qrcode.png");
  assert.equal(napcatQrPath({ NAPCAT_QR_PATH: "  /tmp/custom/qr.png  " }), "/tmp/custom/qr.png");
});

test("NapCat 二维码读取：缺失/目录/非 PNG/截断/超限/正常 PNG", () => {
  const tmp = mkdtempSync(join(tmpdir(), "xbj-napcat-qr-"));
  try {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.deepEqual(readNapcatQr(join(tmp, "missing.png")), { ok: false, reason: "missing" });
    assert.deepEqual(readNapcatQr(tmp), { ok: false, reason: "missing" });

    const textPath = join(tmp, "not-png.png");
    writeFileSync(textPath, "not a png");
    assert.deepEqual(readNapcatQr(textPath), { ok: false, reason: "invalid" });

    const shortPath = join(tmp, "short.png");
    writeFileSync(shortPath, pngSig.subarray(0, 4));
    assert.deepEqual(readNapcatQr(shortPath), { ok: false, reason: "invalid" });

    const bigPath = join(tmp, "big.png");
    writeFileSync(bigPath, Buffer.alloc(1024 * 1024 + 1, 0x89));
    assert.deepEqual(readNapcatQr(bigPath), { ok: false, reason: "too_large" });

    const okPath = join(tmp, "qrcode.png");
    const png = Buffer.concat([pngSig, Buffer.from("fake-png-body")]);
    writeFileSync(okPath, png);
    const result = readNapcatQr(okPath);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.png.equals(png), true);
      assert.equal(result.mtimeMs > 0, true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("OneBot 状态/登录信息解析：严格校验并返回安全默认", () => {
  assert.deepEqual(
    parseOneBotStatus({ status: "ok", retcode: 0, data: { online: true, good: true } }),
    { ok: true, online: true }
  );
  assert.deepEqual(parseOneBotStatus({ status: "ok", data: { online: false } }), {
    ok: true,
    online: false,
  });
  assert.deepEqual(parseOneBotStatus({ status: "ok", data: { online: "true" } }), {
    ok: true,
    online: false,
  });
  assert.deepEqual(parseOneBotStatus({ status: "ok", data: { online: 1 } }), {
    ok: true,
    online: false,
  });
  for (const payload of [
    null,
    undefined,
    "ok",
    42,
    [],
    { status: "failed", data: { online: true } },
    { status: "ok", data: null },
    { status: "ok", data: [] },
  ]) {
    assert.deepEqual(parseOneBotStatus(payload), { ok: false, online: false });
  }

  assert.deepEqual(
    parseOneBotLoginInfo({
      status: "ok",
      retcode: 0,
      data: { user_id: 3068796784, nickname: " 1号线报员 " },
    }),
    { ok: true, userId: "3068796784", nickname: "1号线报员" }
  );
  assert.deepEqual(
    parseOneBotLoginInfo({
      status: "ok",
      data: { user_id: " 3068796784 ", nickname: "昵称\n换行" },
    }),
    { ok: true, userId: "3068796784", nickname: "昵称 换行" }
  );
  assert.deepEqual(
    parseOneBotLoginInfo({ status: "ok", data: { user_id: "0123456789", nickname: 123 } }),
    { ok: true, userId: "", nickname: "" }
  );
  assert.deepEqual(
    parseOneBotLoginInfo({ status: "failed", data: { user_id: 3068796784, nickname: "x" } }),
    { ok: false, userId: "", nickname: "" }
  );
  for (const payload of [null, undefined, "ok", { status: "ok", data: null }]) {
    assert.deepEqual(parseOneBotLoginInfo(payload), { ok: false, userId: "", nickname: "" });
  }
});

test("NapCat 状态：未配置或非法 base 不发请求，返回固定脱敏错误", async () => {
  for (const env of [
    {},
    { ONEBOT_API_BASE: "  " },
    { ONEBOT_API_BASE: "http://evil.example.com", ONEBOT_TOKEN: "TOP_SECRET" },
    { ONEBOT_API_BASE: "https://u:p@bot.example.com", ONEBOT_TOKEN: "TOP_SECRET" },
    { ONEBOT_API_BASE: "https://bot.example.com/?token=x", ONEBOT_TOKEN: "TOP_SECRET" },
    { ONEBOT_API_BASE: "ftp://bot.example.com", ONEBOT_TOKEN: "TOP_SECRET" },
    { ONEBOT_API_BASE: "not-a-url", ONEBOT_TOKEN: "TOP_SECRET" },
  ]) {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return jsonResponse({ status: "ok", data: { online: true } });
    }) as unknown as typeof fetch;
    const result = await fetchNapcatStatus({
      env,
      fetchImpl,
      now: () => new Date("2026-12-23T08:00:00.000Z"),
    });
    assert.equal(called, 0);
    assert.deepEqual(result, {
      configured: false,
      online: false,
      checkedAt: "2026-12-23T08:00:00.000Z",
      error: "onebot_not_configured",
    });
  }
});

test("NapCat 状态：在线时带 Bearer 调 get_status + get_login_info，不泄露 token", async () => {
  const { calls, fetchImpl } = stubNapcatFetch(({ url }) => {
    if (url.endsWith("/get_status")) {
      return jsonResponse({ status: "ok", retcode: 0, data: { online: true, good: true } });
    }
    return jsonResponse({
      status: "ok",
      retcode: 0,
      data: { user_id: 3068796784, nickname: "1号线报员" },
    });
  });
  const result = await fetchNapcatStatus({
    env: { ONEBOT_API_BASE: "http://host.docker.internal:5700/", ONEBOT_TOKEN: " TOP_SECRET " },
    fetchImpl,
    now: () => new Date("2026-12-23T08:00:01.000Z"),
  });
  assert.deepEqual(result, {
    configured: true,
    online: true,
    checkedAt: "2026-12-23T08:00:01.000Z",
    userId: "3068796784",
    nickname: "1号线报员",
  });
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "http://host.docker.internal:5700/get_status",
      "http://host.docker.internal:5700/get_login_info",
    ]
  );
  for (const call of calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.cache, "no-store");
    assert.equal(call.hasSignal, true);
    assert.equal(call.headers?.Authorization, "Bearer TOP_SECRET");
    assert.equal(call.headers?.Accept, "application/json");
  }
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("TOP_SECRET"), false);
  assert.equal(serialized.includes("host.docker.internal"), false);
});

test("NapCat 状态：离线不查登录信息；HTTP/JSON/畸形响应降级为固定错误码", async () => {
  const offline = stubNapcatFetch(() =>
    jsonResponse({ status: "ok", retcode: 0, data: { online: false } })
  );
  const offlineResult = await fetchNapcatStatus({
    env: { ONEBOT_API_BASE: "http://127.0.0.1:5700", ONEBOT_TOKEN: "" },
    fetchImpl: offline.fetchImpl,
    now: () => new Date("2026-12-23T08:00:00.000Z").getTime(),
  });
  assert.deepEqual(offlineResult, {
    configured: true,
    online: false,
    checkedAt: "2026-12-23T08:00:00.000Z",
  });
  assert.equal(offline.calls.length, 1);
  assert.equal(offline.calls[0].url, "http://127.0.0.1:5700/get_status");
  assert.equal(offline.calls[0].headers?.Authorization, undefined);

  const errorCases: Array<() => Response> = [
    () => jsonResponse({ status: "failed", retcode: 100, data: null }),
    () => jsonResponse({ status: "ok", data: null }),
    () => jsonResponse({ status: "ok", data: { online: true } }, 500),
    () => new Response("not json", { status: 200 }),
  ];
  for (const respond of errorCases) {
    const stub = stubNapcatFetch(respond);
    const result = await fetchNapcatStatus({
      env: { ONEBOT_API_BASE: "https://bot.example.com/onebot", ONEBOT_TOKEN: "TOP_SECRET" },
      fetchImpl: stub.fetchImpl,
      now: () => new Date("2026-12-23T08:00:00.000Z"),
    });
    assert.deepEqual(result, {
      configured: true,
      online: false,
      checkedAt: "2026-12-23T08:00:00.000Z",
      error: "onebot_unreachable",
    });
    assert.equal(JSON.stringify(result).includes("TOP_SECRET"), false);
  }
});

test("NapCat 状态：在线但登录信息失败/畸形时仍保持在线并安全降级", async () => {
  const loginMalformed = stubNapcatFetch(({ url }) =>
    url.endsWith("/get_status")
      ? jsonResponse({ status: "ok", data: { online: true } })
      : jsonResponse({ status: "ok", data: { user_id: "abc", nickname: ["x"] } })
  );
  const malformed = await fetchNapcatStatus({
    env: { ONEBOT_API_BASE: "http://localhost:5700" },
    fetchImpl: loginMalformed.fetchImpl,
    now: () => new Date("2026-12-23T08:00:00.000Z"),
  });
  assert.deepEqual(malformed, {
    configured: true,
    online: true,
    checkedAt: "2026-12-23T08:00:00.000Z",
  });
  assert.equal(loginMalformed.calls.length, 2);

  const loginHttpError = stubNapcatFetch(({ url }) =>
    url.endsWith("/get_status")
      ? jsonResponse({ status: "ok", data: { online: true } })
      : jsonResponse({ status: "failed", data: null }, 500)
  );
  const errored = await fetchNapcatStatus({
    env: { ONEBOT_API_BASE: "http://localhost:5700" },
    fetchImpl: loginHttpError.fetchImpl,
    now: () => new Date("2026-12-23T08:00:00.000Z"),
  });
  assert.deepEqual(errored, {
    configured: true,
    online: true,
    checkedAt: "2026-12-23T08:00:00.000Z",
    error: "onebot_unreachable",
  });
});

test("NapCat 状态：网络异常/超时返回固定脱敏错误码，不含 token", async () => {
  const env = { ONEBOT_API_BASE: "http://127.0.0.1:5700", ONEBOT_TOKEN: "TOP_SECRET_TOKEN" };
  const network = await fetchNapcatStatus({
    env,
    now: () => new Date("2026-12-23T08:00:00.000Z"),
    fetchImpl: (async () => {
      throw new Error(
        "connect ECONNREFUSED http://127.0.0.1:5700/get_status?token=TOP_SECRET_TOKEN"
      );
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(network, {
    configured: true,
    online: false,
    checkedAt: "2026-12-23T08:00:00.000Z",
    error: "onebot_unreachable",
  });
  assert.equal(JSON.stringify(network).includes("TOP_SECRET_TOKEN"), false);
  assert.equal((network.error ?? "").includes("TOP_SECRET_TOKEN"), false);

  for (const name of ["TimeoutError", "AbortError"]) {
    const timeout = await fetchNapcatStatus({
      env,
      now: () => new Date("2026-12-23T08:00:00.000Z"),
      fetchImpl: (async () => {
        const err = new Error(`timed out (${name}) with TOP_SECRET_TOKEN`);
        err.name = name;
        throw err;
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(timeout, {
      configured: true,
      online: false,
      checkedAt: "2026-12-23T08:00:00.000Z",
      error: "onebot_timeout",
    });
    assert.equal(JSON.stringify(timeout).includes("TOP_SECRET_TOKEN"), false);
  }
});

test("定时脚本加固：令牌临时文件 trap、CRLF 清理与 docker cp 失败即退出", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const health = read("deploy/health-cron.sh");
  const worker = read("deploy/worker-cron.sh");
  const prune = read("deploy/prune-noimage-cron.sh");

  assert.match(health, /HDR=\$\(mktemp\)/);
  assert.match(health, /trap 'rm -f "\$HDR"' EXIT/);
  assert.match(worker, /trap 'rm -f "\$HDR"' EXIT/);
  assert.match(health, /sub\(\/\\r\$\/, ""\)/);
  assert.match(worker, /sub\(\/\\r\$\/, ""\)/);
  assert.match(prune, /^set -eu$/m);
  assert.match(prune, /if ! sudo docker cp [^\n]*; then[\s\S]*?exit 1[\s\S]*?\nfi/);
});

test("日报脚本：发送前原子占位抢占幂等标记，失败计数非零返回 1", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const email = read("deploy/digest/send-digest.mjs");
  const discount = read("deploy/discount-digest/send-discount-digest.mjs");
  const lowPrice = read("deploy/low-price-digest/send-low-price-digest.mjs");

  assert.ok(email.includes("detail = 'running'"));
  assert.match(
    email,
    /INSERT INTO digest_runs[\s\S]*?ON CONFLICT\(digest_date\) DO UPDATE SET[\s\S]*?WHERE digest_runs\.sent = 0/
  );
  assert.match(email, /return failed > 0 \? 1 : 0;/);

  for (const src of [discount, lowPrice]) {
    assert.match(
      src,
      /INSERT INTO channels_meta \(k, v\) VALUES \(\?, \?\)[\s\S]*?ON CONFLICT\(k\) DO NOTHING/
    );
    assert.match(src, /DELETE FROM channels_meta WHERE k = \? AND v = \?/);
    assert.match(src, /UPDATE channels_meta SET v = \? WHERE k = \? AND v = \?/);
    assert.ok(src.includes("JSON.stringify({ pending: true, stamp })"));
    assert.ok(src.includes("--dry-run"));
    assert.ok(src.includes("--force"));
  }
  assert.ok(discount.includes("discount_digest:sent:${shanghaiDate}"));
  assert.ok(lowPrice.includes("lowPriceDigestSentKey(shanghaiDate, source)"));
});

test("精选日报 claimRun：running 租约内不可抢占、超时回收、完成态与 --force 语义（SQLite 夹具）", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const email = readFileSync(join(root, "deploy/digest/send-digest.mjs"), "utf8");
  const leaseMatch = /const RUN_LEASE_MINUTES\s*=\s*(\d+)/.exec(email);
  assert.ok(leaseMatch, "RUN_LEASE_MINUTES 应为具名常量");
  const leaseMinutes = Number(leaseMatch[1]);
  assert.ok(leaseMinutes >= 5 && leaseMinutes <= 10, "租约窗口应在 5–10 分钟");
  assert.ok(email.includes("detail = 'running'"));
  assert.match(
    email,
    /WHERE digest_runs\.sent = 0[\s\S]*?AND digest_runs\.detail = 'running'[\s\S]*?AND digest_runs\.created_at < \?/
  );
  const forceBranch = /const sql = FORCE\s*\?\s*`([\s\S]*?)`/.exec(email);
  assert.ok(forceBranch, "--force 分支存在");
  assert.equal(forceBranch[1].includes("WHERE"), false, "--force 仍无条件覆盖");

  const fnMatch = /function claimRun\(db\)\s*\{[\s\S]*?\n\}/.exec(email);
  assert.ok(fnMatch, "claimRun 函数存在");
  const buildClaimRun = new Function(
    "FORCE",
    "RUN_LEASE_MINUTES",
    "today",
    "clock",
    `${fnMatch[0]}\nreturn claimRun;`
  ) as (
    force: boolean,
    lease: number,
    date: string,
    clock: { now: () => string; ago: (minutes: number) => string }
  ) => (db: InstanceType<typeof Database>) => boolean;

  const pad = (n: number) => String(n).padStart(2, "0");
  const fmt = (ms: number) => {
    const d = new Date(ms + 8 * 60_000); // UTC+8 站点墙钟，与 siteClock 同口径
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(
      d.getUTCDate()
    )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };
  const baseMs = Date.parse("2026-12-26T04:00:00.000Z");
  const today = fmt(baseMs).slice(0, 10);
  const fixedClock = (ms: number) => ({
    now: () => fmt(ms),
    ago: (minutes: number) => fmt(ms - minutes * 60_000),
  });
  const claim = (db: InstanceType<typeof Database>, force: boolean, ms = baseMs) =>
    buildClaimRun(force, leaseMinutes, today, fixedClock(ms))(db);
  const row = (db: InstanceType<typeof Database>) =>
    db
      .prepare("SELECT sent, failed, detail, created_at FROM digest_runs WHERE digest_date = ?")
      .get(today) as
      { sent: number; failed: number; detail: string; created_at: string } | undefined;

  const tmp = mkdtempSync(join(tmpdir(), "xbj-email-claim-"));
  const db = new Database(join(tmp, "zhxb.db"));
  db.exec(`
    CREATE TABLE digest_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digest_date TEXT NOT NULL UNIQUE,
      sent INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  try {
    assert.equal(claim(db, false), true, "空表首次抢占成功");
    assert.equal(row(db)?.detail, "running");
    assert.equal(row(db)?.created_at, fmt(baseMs));

    assert.equal(claim(db, false, baseMs + 60_000), false, "租约内重叠实例不得抢占");
    assert.equal(
      claim(db, false, baseMs + (leaseMinutes - 1) * 60_000),
      false,
      "租约到期前不得抢占"
    );
    assert.equal(row(db)?.created_at, fmt(baseMs), "被拒的抢占不改写原占位时间");

    const expiredMs = baseMs + (leaseMinutes + 1) * 60_000;
    assert.equal(claim(db, false, expiredMs), true, "租约超时后允许回收崩溃占位");
    assert.equal(row(db)?.created_at, fmt(expiredMs), "回收后刷新租约起点");
    assert.equal(claim(db, false, expiredMs + 60_000), false, "回收后新租约内再次拒绝重叠");
    assert.equal(claim(db, true, expiredMs + 2 * 60_000), true, "--force 无条件覆盖 running");

    const complete = (sent: number, failed: number, detail: string) => {
      db.prepare("DELETE FROM digest_runs WHERE digest_date = ?").run(today);
      db.prepare(
        `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(today, sent, failed, detail, fmt(baseMs - 24 * 3600_000));
    };
    complete(3, 0, "");
    assert.equal(claim(db, false, expiredMs), false, "已成功发送的记录永不抢占");
    assert.equal(claim(db, true, expiredMs), true, "--force 可覆盖成功记录");

    complete(0, 2, "a***: ECONNREFUSED | b***: ECONNREFUSED");
    assert.equal(claim(db, false, expiredMs), false, "sent=0,failed>0 完成态不得误抢占");
    complete(0, 0, "smtp-not-configured");
    assert.equal(claim(db, false, expiredMs), false, "零发送完成态不得误抢占");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("QQ 群日报异常释放占位：两条推送在 finalize 抛错时仅释放自身 pending 占位", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const discountKey = `discount_digest:sent:${date}`;
  const manualKey = lowPriceDigestSentKey(date, "manual");
  const cronKey = lowPriceDigestSentKey(date, "cron");
  const discount = readFileSync(
    join(root, "deploy/discount-digest/send-discount-digest.mjs"),
    "utf8"
  );
  const lowPrice = readFileSync(
    join(root, "deploy/low-price-digest/send-low-price-digest.mjs"),
    "utf8"
  );
  for (const src of [discount, lowPrice]) {
    assert.match(src, /try \{[\s\S]*?releaseClaim\(db, sentKey, claim\)[\s\S]*?throw err;/);
    assert.match(src, /DELETE FROM channels_meta WHERE k = \? AND v = \?/);
  }

  let sendCount = 0;
  const server = createServer((req, res) => {
    sendCount += 1;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        JSON.parse(body);
      } catch {
        // 只记录发送次数，响应固定成功
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 7700 + sendCount } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 OneBot stub 未拿到端口");

  const setup = () => {
    const tmp = mkdtempSync(join(tmpdir(), "xbj-claim-exception-"));
    const dbPath = join(tmp, "zhxb.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY);
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY,
        channel_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        coupon TEXT NOT NULL DEFAULT '',
        price REAL NOT NULL,
        price_flag TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        published_at TEXT NOT NULL,
        expires_at TEXT NOT NULL DEFAULT '',
        expiry_confidence INTEGER NOT NULL DEFAULT 0,
        invalid_score INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE post_links (
        id INTEGER PRIMARY KEY,
        post_id INTEGER NOT NULL,
        raw_url TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        clicks INTEGER NOT NULL DEFAULT 0,
        is_broken INTEGER NOT NULL DEFAULT 0,
        provider TEXT NOT NULL DEFAULT ''
      );
      CREATE TRIGGER finalize_boom BEFORE UPDATE ON channels_meta
        BEGIN SELECT RAISE(ABORT, 'simulated finalize failure'); END;
    `);
    db.prepare("INSERT INTO channels (id) VALUES (1)").run();
    db.prepare(
      `INSERT INTO posts
         (id, channel_id, title, price, status, published_at)
       VALUES (400002, 1, '测试好货 原价199 到手99', 0.01, 'published', ?)`
    ).run(stampMinutesAgo(5));
    db.prepare(
      `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
       VALUES (5003, 400002, 'https://item.jd.com/3.html', 'https://u.jd.com/abc', '京东', 'jd')`
    ).run();
    return { tmp, dbPath, db };
  };
  const run = (
    script: string,
    dbPath: string,
    extraEnv: Record<string, string> = {},
    args: string[] = []
  ) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", script, ...args], {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS: "",
          DB_PATH: dbPath,
          SITE_URL: "https://xianbaoju.com",
          QMSG_KEY: "",
          QMSG_GROUP: "",
          ONEBOT_API_BASE: `http://127.0.0.1:${address.port}`,
          ONEBOT_GROUP_ID: "1070858812",
          ONEBOT_TOKEN: "",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (out += chunk));
      child.stderr?.on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
  const meta = (db: InstanceType<typeof Database>, key: string) =>
    (db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(key) as { v: string } | undefined)
      ?.v;
  const metaCount = (db: InstanceType<typeof Database>) =>
    (db.prepare("SELECT COUNT(*) AS n FROM channels_meta").get() as { n: number }).n;

  {
    const { tmp, dbPath, db } = setup();
    try {
      const failed = await run("deploy/discount-digest/send-discount-digest.mjs", dbPath);
      assert.equal(failed.code, 1, failed.out);
      assert.equal(sendCount, 1);
      assert.equal(metaCount(db), 0, "finalize 异常后 pending 占位应被释放");
      assert.equal(meta(db, discountKey), undefined);

      db.exec("DROP TRIGGER finalize_boom;");
      const ok = await run("deploy/discount-digest/send-discount-digest.mjs", dbPath);
      assert.equal(ok.code, 0, ok.out);
      assert.equal(sendCount, 2);
      assert.equal(JSON.parse(meta(db, discountKey) ?? "{}").channel, "onebot");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  {
    const { tmp, dbPath, db } = setup();
    try {
      const failed = await run("deploy/low-price-digest/send-low-price-digest.mjs", dbPath, {
        DIGEST_SOURCE: "manual",
      });
      assert.equal(failed.code, 1, failed.out);
      assert.equal(sendCount, 3);
      assert.equal(metaCount(db), 0, "异常只释放自身占位，不影响 cron 幂等键");
      assert.equal(meta(db, manualKey), undefined);
      assert.equal(meta(db, cronKey), undefined);

      db.exec("DROP TRIGGER finalize_boom;");
      const ok = await run("deploy/low-price-digest/send-low-price-digest.mjs", dbPath, {
        DIGEST_SOURCE: "manual",
      });
      assert.equal(ok.code, 0, ok.out);
      assert.equal(sendCount, 4);
      assert.ok(meta(db, manualKey), "manual 幂等键写入成功");
      assert.equal(meta(db, cronKey), undefined, "manual 真发不占用 cron 幂等键");

      const forced = await run(
        "deploy/low-price-digest/send-low-price-digest.mjs",
        dbPath,
        { DIGEST_SOURCE: "manual" },
        ["--force"]
      );
      assert.equal(forced.code, 0, forced.out);
      assert.equal(sendCount, 5, "--force 覆盖 manual 幂等键后仍可重发");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

test("QQ 群日报 claimSentKey：过期 pending 租约接管、fresh pending/已完成阻断与 --force 覆盖（子进程 + SQLite/HTTP stub）", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const targets = [
    {
      script: "deploy/discount-digest/send-discount-digest.mjs",
      key: `discount_digest:sent:${date}`,
      channel: "onebot",
    },
    {
      script: "deploy/low-price-digest/send-low-price-digest.mjs",
      key: lowPriceDigestSentKey(date, "cron"),
      channel: undefined,
    },
  ];
  let sendCount = 0;
  const server = createServer((req, res) => {
    sendCount += 1;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        JSON.parse(body);
      } catch {
        // 只记发送次数，响应固定成功
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 8000 + sendCount } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 OneBot stub 未拿到端口");

  const withDb = async (
    fn: (dbPath: string, db: InstanceType<typeof Database>) => Promise<void>
  ) => {
    const tmp = mkdtempSync(join(tmpdir(), "xbj-digest-lease-"));
    const dbPath = join(tmp, "zhxb.db");
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE channels (id INTEGER PRIMARY KEY);
        CREATE TABLE posts (
          id INTEGER PRIMARY KEY,
          channel_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          coupon TEXT NOT NULL DEFAULT '',
          price REAL NOT NULL,
          price_flag TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          published_at TEXT NOT NULL,
          expires_at TEXT NOT NULL DEFAULT '',
          expiry_confidence INTEGER NOT NULL DEFAULT 0,
          invalid_score INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE post_links (
          id INTEGER PRIMARY KEY,
          post_id INTEGER NOT NULL,
          raw_url TEXT NOT NULL DEFAULT '',
          target_url TEXT NOT NULL DEFAULT '',
          label TEXT NOT NULL DEFAULT '',
          clicks INTEGER NOT NULL DEFAULT 0,
          is_broken INTEGER NOT NULL DEFAULT 0,
          provider TEXT NOT NULL DEFAULT ''
        );
      `);
      db.prepare("INSERT INTO channels (id) VALUES (1)").run();
      db.prepare(
        `INSERT INTO posts
           (id, channel_id, title, price, status, published_at)
         VALUES (400003, 1, '测试好货 原价199 到手99', 0.01, 'published', ?)`
      ).run(stampMinutesAgo(5));
      db.prepare(
        `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
         VALUES (5004, 400003, 'https://item.jd.com/4.html', 'https://u.jd.com/abc', '京东', 'jd')`
      ).run();
      await fn(dbPath, db);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  const run = (script: string, dbPath: string, args: string[] = []) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", script, ...args], {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS: "",
          DB_PATH: dbPath,
          SITE_URL: "https://xianbaoju.com",
          ONEBOT_API_BASE: `http://127.0.0.1:${address.port}`,
          ONEBOT_GROUP_ID: "1070858812",
          ONEBOT_TOKEN: "TOP_SECRET",
          QMSG_KEY: "",
          QMSG_GROUP: "",
          DIGEST_SOURCE: "cron",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (out += chunk));
      child.stderr?.on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
  const meta = (db: InstanceType<typeof Database>, key: string) => {
    const row = db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(key) as
      { v: string } | undefined;
    return row ? (JSON.parse(row.v) as Record<string, unknown>) : undefined;
  };
  const seed = (db: InstanceType<typeof Database>, key: string, value: string) =>
    db.prepare("INSERT INTO channels_meta (k, v) VALUES (?, ?)").run(key, value);
  const assertNoSecret = (out: string) => assert.ok(!out.includes("TOP_SECRET"), out);

  try {
    for (const { script, key, channel } of targets) {
      // ① 过期 pending（>5min）：崩溃残留应被原子接管并替换为完成标记
      await withDb(async (dbPath, db) => {
        seed(db, key, JSON.stringify({ pending: true, stamp: stampMinutesAgo(8) }));
        const before = sendCount;
        const result = await run(script, dbPath);
        assert.equal(result.code, 0, result.out);
        assertNoSecret(result.out);
        assert.equal(sendCount, before + 1, `${script}: 过期 pending 应被接管并发送`);
        const value = meta(db, key);
        assert.equal(value?.pending, undefined, `${script}: pending 应被完成标记替换`);
        assert.equal(
          value?.channel,
          channel,
          `${script}: out=${result.out} meta=${JSON.stringify(value)} key=${key}`
        );
        assert.equal(value?.messageId, 8000 + sendCount);
        assert.notEqual(value?.stamp, stampMinutesAgo(8), `${script}: 租约起点应刷新`);
      });

      // ② 租约内 fresh pending（<5min）：不得抢占，也不得改写占位
      await withDb(async (dbPath, db) => {
        const fresh = JSON.stringify({ pending: true, stamp: stampMinutesAgo(1) });
        seed(db, key, fresh);
        const before = sendCount;
        const skipped = await run(script, dbPath);
        assert.equal(skipped.code, 0, skipped.out);
        assertNoSecret(skipped.out);
        assert.match(skipped.out, /今日已发送/);
        assert.equal(sendCount, before, `${script}: fresh pending 不得发送`);
        assert.equal(JSON.stringify(meta(db, key)), fresh, `${script}: fresh pending 不得改写`);

        const forced = await run(script, dbPath, ["--force"]);
        assert.equal(forced.code, 0, forced.out);
        assertNoSecret(forced.out);
        assert.equal(sendCount, before + 1, `${script}: --force 可覆盖 fresh pending`);
        assert.equal(meta(db, key)?.pending, undefined);
        assert.equal(meta(db, key)?.messageId, 8000 + sendCount);
      });

      // ③ 已完成标记（即使 stamp 很久以前）：绝不被当作过期 pending 回退
      await withDb(async (dbPath, db) => {
        const completed = JSON.stringify({
          channel: "onebot",
          messageId: 77777,
          title: "旧完成标记",
          stamp: stampMinutesAgo(120),
        });
        seed(db, key, completed);
        const before = sendCount;
        const skipped = await run(script, dbPath);
        assert.equal(skipped.code, 0, skipped.out);
        assertNoSecret(skipped.out);
        assert.match(skipped.out, /今日已发送/);
        assert.equal(sendCount, before, `${script}: 已完成标记不得重发`);
        assert.equal(JSON.stringify(meta(db, key)), completed, `${script}: 已完成标记不得改写`);

        const forced = await run(script, dbPath, ["--force"]);
        assert.equal(forced.code, 0, forced.out);
        assertNoSecret(forced.out);
        assert.equal(sendCount, before + 1, `${script}: --force 仍覆盖已完成标记`);
        assert.equal(meta(db, key)?.messageId, 8000 + sendCount);
      });
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test("精选日报早退不覆盖 running 租约，抢占前不清理未确认订阅（SQLite 夹具）", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "xbj-email-early-"));
  const dbPath = join(tmp, "zhxb.db");
  const pad = (n: number) => String(n).padStart(2, "0");
  const fmt = (ms: number) => {
    const d = new Date(ms + 8 * 60_000); // UTC+8 站点墙钟，与 siteClock 同口径
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(
      d.getUTCDate()
    )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };
  const now = fmt(Date.now());
  const longAgo = fmt(Date.now() - 31 * 24 * 3600_000);
  const date = now.slice(0, 10);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE digest_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      digest_date TEXT NOT NULL UNIQUE,
      sent INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      token TEXT NOT NULL,
      confirmed_at TEXT,
      unsubscribed_at TEXT,
      last_sent_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      channel_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      price TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
    CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
    CREATE TABLE link_clicks (post_id INTEGER NOT NULL, created_at TEXT NOT NULL);
  `);
  db.prepare(
    `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
     VALUES (?, 0, 0, 0, 'running', ?)`
  ).run(date, now);
  db.prepare(
    `INSERT INTO email_subscribers (email, token, confirmed_at, created_at)
     VALUES ('a@example.com', 'tok-a', ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO email_subscribers (email, token, confirmed_at, created_at)
     VALUES ('old@example.com', 'tok-old', NULL, ?)`
  ).run(longAgo);

  const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["deploy/digest/send-digest.mjs"], {
      cwd: root,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        DB_PATH: dbPath,
        SITE_URL: "https://xianbaoju.com",
        TZ_OFFSET: "480",
        ENV_FILE: join(tmp, "missing.env"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (out += chunk));
    child.stderr?.on("data", (chunk: string) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });

  try {
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /过去 24h 无内容，跳过/);
    const run = db
      .prepare(
        "SELECT sent, failed, skipped, detail, created_at FROM digest_runs WHERE digest_date = ?"
      )
      .get(date) as
      | { sent: number; failed: number; skipped: number; detail: string; created_at: string }
      | undefined;
    assert.equal(run?.detail, "running", "早退不得覆盖另一实例持有的 running 租约");
    assert.equal(run?.created_at, now, "早退不得改写租约起点");
    const unconfirmed = db
      .prepare("SELECT email FROM email_subscribers WHERE email = 'old@example.com'")
      .get();
    assert.ok(unconfirmed, "未抢占成功前不得清理未确认订阅");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("最划算日报 OneBot 文案：1000 码点长标题、/go 优先、/p 回落与站点校验", () => {
  const title250 = "好".repeat(239) + " 原价199 到手99";
  assert.equal(Array.from(title250).length, 250);
  assert.equal(
    buildDiscountDigestMessage(title250, "https://xianbaoju.com", 7001, 400001),
    `线报局今日最划算：${title250}\nhttps://xianbaoju.com/go/7001`
  );

  // linkId 合法时优先站内推广跳转；linkId 非法时回落详情页 /p/<postId>
  assert.equal(
    buildDiscountDigestMessage("好货", "https://xianbaoju.com", 7001, 400001),
    "线报局今日最划算：好货\nhttps://xianbaoju.com/go/7001"
  );
  for (const linkId of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      buildDiscountDigestMessage("好货", "https://xianbaoju.com", linkId, 400001),
      "线报局今日最划算：好货\nhttps://xianbaoju.com/p/400001"
    );
  }

  // 控制字符/空白归一 + 站点尾斜杠归一
  assert.equal(
    buildDiscountDigestMessage("  好货\n 限时 ", "https://xianbaoju.com///", 1, 2),
    "线报局今日最划算：好货 限时\nhttps://xianbaoju.com/go/1"
  );

  // 空标题、非法站点、两者 ID 均非法返回 ""
  assert.equal(buildDiscountDigestMessage("", "https://xianbaoju.com", 1, 2), "");
  assert.equal(buildDiscountDigestMessage("   \n ", "https://xianbaoju.com", 1, 2), "");
  for (const site of [
    "javascript:alert(1)",
    "https://xianbaoju.com/?a=1",
    "https://xianbaoju.com/#x",
    "https://xianbaoju.com/a b",
    "https://xianbaoju.com\n/x",
    "not-a-url",
  ]) {
    assert.equal(buildDiscountDigestMessage("好货", site, 1, 2), "", site);
  }
  assert.equal(buildDiscountDigestMessage("好货", "https://xianbaoju.com", 0, -1), "");

  // OneBot 允许标题里的 URL/IPv4/长数字，原样保留（不同于 Qmsg 路径）
  const raw = "好货 https://x.cn/go?a=1 地址 1.2.3.4 订单 123456789 元";
  assert.equal(
    buildDiscountDigestMessage(raw, "https://xianbaoju.com", 7001, 400001),
    `线报局今日最划算：${raw}\nhttps://xianbaoju.com/go/7001`
  );

  // 超 1000 码点按码点截断并带 "…"，不切碎 emoji 代理对
  const long = "好😀".repeat(600);
  const result = buildDiscountDigestMessage(long, "https://xianbaoju.com", 0, 400001);
  const expectedTitle = `线报局今日最划算：${"好😀".repeat(500)}…`;
  assert.equal(result, `${expectedTitle}\nhttps://xianbaoju.com/p/400001`);
  assert.equal(Array.from(result.split("\n")[0]).length, "线报局今日最划算：".length + 1001);
  assert.ok(!result.includes("\uFFFD"));
});

test("最划算日报 OneBot 子进程：/go 推广链、无链 /p 回落与 250 码点长标题不截断", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const sentKey = `discount_digest:sent:${date}`;
  const messages: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        messages.push(String(JSON.parse(body).message ?? ""));
      } catch {
        messages.push("");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 9000 + messages.length } })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 OneBot stub 未拿到端口");

  const withDb = async (
    fn: (dbPath: string, db: InstanceType<typeof Database>) => Promise<void>
  ) => {
    const tmp = mkdtempSync(join(tmpdir(), "xbj-discount-onebot-"));
    const dbPath = join(tmp, "zhxb.db");
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE channels (id INTEGER PRIMARY KEY);
        CREATE TABLE posts (
          id INTEGER PRIMARY KEY,
          channel_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          coupon TEXT NOT NULL DEFAULT '',
          price REAL NOT NULL,
          price_flag TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          published_at TEXT NOT NULL,
          expires_at TEXT NOT NULL DEFAULT '',
          expiry_confidence INTEGER NOT NULL DEFAULT 0,
          invalid_score INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE post_links (
          id INTEGER PRIMARY KEY,
          post_id INTEGER NOT NULL,
          raw_url TEXT NOT NULL DEFAULT '',
          target_url TEXT NOT NULL DEFAULT '',
          label TEXT NOT NULL DEFAULT '',
          clicks INTEGER NOT NULL DEFAULT 0,
          is_broken INTEGER NOT NULL DEFAULT 0,
          provider TEXT NOT NULL DEFAULT ''
        );
      `);
      db.prepare("INSERT INTO channels (id) VALUES (1)").run();
      await fn(dbPath, db);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  const run = (dbPath: string) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "deploy/discount-digest/send-discount-digest.mjs"],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            DB_PATH: dbPath,
            SITE_URL: "https://xianbaoju.com",
            QMSG_KEY: "",
            QMSG_GROUP: "",
            ONEBOT_API_BASE: `http://127.0.0.1:${address.port}`,
            ONEBOT_GROUP_ID: "1070858812",
            ONEBOT_TOKEN: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (out += chunk));
      child.stderr?.on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
  const meta = (db: InstanceType<typeof Database>) => {
    const row = db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(sentKey) as
      { v: string } | undefined;
    return row ? (JSON.parse(row.v) as Record<string, unknown>) : undefined;
  };
  const seedPost = (db: InstanceType<typeof Database>, id: number, title: string) =>
    db
      .prepare(
        `INSERT INTO posts (id, channel_id, title, price, status, published_at)
         VALUES (?, 1, ?, 99, 'published', ?)`
      )
      .run(id, title, stampMinutesAgo(5));
  const seedLink = (
    db: InstanceType<typeof Database>,
    id: number,
    postId: number,
    provider: string
  ) =>
    db
      .prepare(
        `INSERT INTO post_links (id, post_id, raw_url, target_url, label, provider)
         VALUES (?, ?, 'https://item.tb.com/1.html', 'https://s.tb.cn/abc', '淘宝', ?)`
      )
      .run(id, postId, provider);

  try {
    // ① 带 tb 推广链：群消息落到 /go/7001，幂等 JSON 记录 postId/linkId
    await withDb(async (dbPath, db) => {
      seedPost(db, 400010, "测试好货 原价199 到手99");
      seedLink(db, 7001, 400010, "tb");
      const before = messages.length;
      const result = await run(dbPath);
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /channel=onebot/);
      assert.match(result.out, /postId=400010 linkId=7001/);
      assert.equal(messages.length, before + 1);
      assert.equal(
        messages[before],
        "线报局今日最划算：测试好货 原价199 到手99\nhttps://xianbaoju.com/go/7001"
      );
      const value = meta(db);
      assert.equal(value?.channel, "onebot");
      assert.equal(value?.messageId, 9000 + messages.length);
      assert.equal(value?.title, "测试好货 原价199 到手99");
      assert.equal(value?.postId, 400010);
      assert.equal(value?.linkId, 7001);
    });

    // ② 只有 provider 为空的原链：回落 /p/<postId>
    await withDb(async (dbPath, db) => {
      seedPost(db, 400011, "只有原链好货 原价199 到手99");
      seedLink(db, 7002, 400011, "");
      const before = messages.length;
      const result = await run(dbPath);
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /channel=onebot/);
      assert.match(result.out, /postId=400011 linkId=-/);
      assert.equal(messages.length, before + 1);
      assert.equal(
        messages[before],
        "线报局今日最划算：只有原链好货 原价199 到手99\nhttps://xianbaoju.com/p/400011"
      );
      assert.equal(meta(db)?.postId, 400011);
      assert.equal(meta(db)?.linkId, undefined);
    });

    // ③ 250 码点长标题：不再在 200 码点处截断
    await withDb(async (dbPath, db) => {
      const longTitle = "好".repeat(239) + " 原价199 到手99";
      assert.equal(Array.from(longTitle).length, 250);
      seedPost(db, 400012, longTitle);
      seedLink(db, 7003, 400012, "tb");
      const before = messages.length;
      const result = await run(dbPath);
      assert.equal(result.code, 0, result.out);
      assert.equal(messages.length, before + 1);
      assert.equal(
        messages[before],
        `线报局今日最划算：${longTitle}\nhttps://xianbaoju.com/go/7003`
      );
      assert.equal(
        Array.from(messages[before].split("\n")[0]).length,
        "线报局今日最划算：".length + 250
      );
      assert.ok(messages[before].includes("好".repeat(239)));
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
