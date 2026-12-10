import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  buildDiscountMessage,
  sendOnebotGroup,
  lowPriceDigestSentKey,
} from "../src/lib/qq-notify.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";

type SentBody = { msg?: string; group?: string };
type FetchCall = { url: string; method?: string; body: SentBody };

function stubFetch(respond: (call: FetchCall) => Response) {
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

test("最低价消息：标题清洗 + 原样站内链接，绝不 URL 编码破坏链接", () => {
  const msg = buildLowPriceMessage("  好货\n 限时 ", "https://xianbaoju.com", 297458);
  assert.equal(msg, "线报局今日最低价：好货 限时\nhttps://xianbaoju.com/p/297458");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com/", 1).endsWith("/p/1"), true);
  assert.equal(buildLowPriceMessage("   ", "https://xianbaoju.com", 1), "");
  assert.equal(buildLowPriceMessage("好货", "javascript:alert(1)", 1), "");
  assert.equal(buildLowPriceMessage("好货", "https://xianbaoju.com", 0), "");
  assert.ok(
    !buildLowPriceMessage("好".repeat(300), "https://xianbaoju.com", 1).includes("好".repeat(201))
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
    const result = await sendOnebotGroup("线报局今日最低价：好货\nhttps://xianbaoju.com/p/1", cfg);
    assert.deepEqual(result, { ok: true, messageId: 77 });
    assert.equal(url, "https://bot.example.com/send_group_msg");
    assert.equal(init.method, "POST");
    assert.equal(init.headers?.Authorization, "Bearer TOP_SECRET");
    assert.deepEqual(JSON.parse(init.body ?? "{}"), {
      group_id: 1070858812,
      message: "线报局今日最低价：好货\nhttps://xianbaoju.com/p/1",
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

test("最低价日报：手动真发不占用 cron 当日幂等键", async () => {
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
  `);
  db.prepare("INSERT INTO channels (id) VALUES (1)").run();
  db.prepare(
    `INSERT INTO posts
       (id, channel_id, title, price, status, published_at)
     VALUES (319370, 1, '测试好货', 0.01, 'published', ?)`
  ).run(stampMinutesAgo(5));

  const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const cronKey = lowPriceDigestSentKey(date, "cron");
  const manualKey = lowPriceDigestSentKey(date, "manual");
  const legacyKey = `low_price_digest:sent:${date}`;
  let sendCount = 0;
  const server = createServer((_req, res) => {
    sendCount += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 1000 + sendCount } }));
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
