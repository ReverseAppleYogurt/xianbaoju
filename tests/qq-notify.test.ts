import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  db.prepare(
    `INSERT INTO posts
       (id, channel_id, title, price, status, published_at)
     VALUES (319370, 1, '测试好货', 0.01, 'published', ?)`
  ).run(stampMinutesAgo(5));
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
    // 群消息必须落到可结算的 /go/{linkId}，而不是 /p/{postId} 详情页。
    assert.equal(messages[0], "线报局今日最低价：测试好货\nhttps://xianbaoju.com/go/5001");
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
    `);
    db.prepare("INSERT INTO channels (id) VALUES (1)").run();
    db.prepare(
      `INSERT INTO posts
         (id, channel_id, title, price, status, published_at)
       VALUES (400001, 1, ?, 99, 'published', ?)`
    ).run("测试好货 原价199 到手99", stampMinutesAgo(5));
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
