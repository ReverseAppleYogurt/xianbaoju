/**
 * 推送订阅与用户规则的 DB 层回归。
 *
 * 纯函数单测（push-rules.test.ts）证明不了这两件事：
 * - 匿名重订阅会不会把已绑定用户的订阅降级成 user_id=0（会绕过全部规则、变成全站推送）；
 * - 分发取到的规则集是否包含「已暂停」的规则（只取 enabled=1 会把暂停误判成从未配置）。
 * 这两个断言必须打在真实 SQLite 上，用与 queries.test.ts 相同的独立临时库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-push-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
  await db.one<{ x: number }>("SELECT 1 AS x");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/test-endpoint";

test("匿名重订阅不得把已绑定用户的订阅降级为 user_id=0", async () => {
  await queries.savePushSubscription({
    endpoint: ENDPOINT,
    p256dh: "key-1",
    auth: "auth-1",
    userId: 7,
  });
  await queries.savePushSubscription({
    endpoint: ENDPOINT,
    p256dh: "key-anon",
    auth: "auth-anon",
    userId: 0,
  });

  const row = (await queries.getPushSubscriptions()).find((s) => s.endpoint === ENDPOINT);
  assert.equal(row?.user_id, 7, "匿名重订阅不能抹掉用户绑定，否则规则全部失效");
  assert.equal(row?.p256dh, "key-1", "匿名重订阅也不能替换密钥");
  assert.equal(row?.auth, "auth-1");
});

test("已登录重订阅可以更新绑定用户与密钥，且不产生第二条记录", async () => {
  await queries.savePushSubscription({
    endpoint: ENDPOINT,
    p256dh: "key-2",
    auth: "auth-2",
    userId: 8,
  });
  const rows = (await queries.getPushSubscriptions()).filter((s) => s.endpoint === ENDPOINT);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, 8);
  assert.equal(rows[0].p256dh, "key-2");
});

test("分发用 getAllPushRules 必须包含已暂停规则，统计口径只取启用", async () => {
  await queries.addPushRule({ userId: 42, kind: "channel", value: "yaya", minPrice: null });
  const created = (await queries.getAllPushRules()).find(
    (r) => r.user_id === 42 && r.value === "yaya"
  );
  assert.ok(created, "新规则应可被分发查询到");

  await queries.togglePushRule(42, created.id, false);
  const all = await queries.getAllPushRules();
  const enabled = await queries.getEnabledPushRules();
  assert.ok(
    all.some((r) => r.id === created.id),
    "暂停后分发仍要看到这条规则"
  );
  assert.ok(!enabled.some((r) => r.id === created.id), "统计口径应过滤掉暂停规则");
  assert.ok(all.find((r) => r.id === created.id)?.enabled === 0);
});

test("重复添加同一规则走 upsert：更新最低价并重新启用，不新增行", async () => {
  await queries.addPushRule({ userId: 43, kind: "keyword", value: "显卡", minPrice: null });
  await queries.addPushRule({ userId: 43, kind: "keyword", value: "显卡", minPrice: 500 });
  const rows = (await queries.getPushRules(43)).filter((r) => r.value === "显卡");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].min_price, 500);
  assert.equal(rows[0].enabled, 1);
});

test("订阅归属可读：匿名创建为 0，登录后重订阅更新为本人", async () => {
  const anonymousEndpoint = "https://fcm.googleapis.com/fcm/send/anon-endpoint";
  await queries.savePushSubscription({
    endpoint: anonymousEndpoint,
    p256dh: "anon-key",
    auth: "anon-auth",
    userId: 0,
  });
  assert.equal((await queries.getPushSubscriptionOwner(anonymousEndpoint))?.user_id, 0);
  assert.equal(
    await queries.getPushSubscriptionOwner("https://fcm.googleapis.com/none"),
    undefined
  );

  await queries.savePushSubscription({
    endpoint: anonymousEndpoint,
    p256dh: "bound-key",
    auth: "bound-auth",
    userId: 55,
  });
  assert.equal((await queries.getPushSubscriptionOwner(anonymousEndpoint))?.user_id, 55);
});

test("删除/停用规则带 user_id 约束，不能操作他人规则", async () => {
  await queries.addPushRule({ userId: 44, kind: "channel", value: "shuma", minPrice: null });
  const rule = (await queries.getPushRules(44)).find((r) => r.value === "shuma");
  assert.ok(rule);

  await queries.deletePushRule(999, rule.id);
  await queries.togglePushRule(999, rule.id, false);
  const afterWrongUser = (await queries.getPushRules(44)).find((r) => r.id === rule.id);
  assert.ok(afterWrongUser, "他人不能删除这条规则");
  assert.equal(afterWrongUser.enabled, 1, "他人不能停用这条规则");
});

test("关闭浏览器推送：只删匿名或本人订阅，不能删他人订阅", async () => {
  const own = "https://fcm.googleapis.com/fcm/send/close-own";
  const other = "https://fcm.googleapis.com/fcm/send/close-other";
  const anon = "https://fcm.googleapis.com/fcm/send/close-anon";
  const anonToOwner = "https://fcm.googleapis.com/fcm/send/close-anon-to-owner";
  for (const [endpoint, userId] of [
    [own, 61],
    [other, 62],
    [anon, 0],
    [anonToOwner, 0],
  ] as const) {
    await queries.savePushSubscription({ endpoint, p256dh: "k", auth: "a", userId });
  }

  await queries.deletePushSubscription(other, 61);
  assert.ok(await queries.getPushSubscriptionOwner(other), "他人订阅不能被删除");

  await queries.deletePushSubscription(own, 61);
  assert.equal(await queries.getPushSubscriptionOwner(own), undefined);

  await queries.deletePushSubscription(anon, 0);
  assert.equal(await queries.getPushSubscriptionOwner(anon), undefined);

  await queries.deletePushSubscription(anonToOwner, 61);
  assert.equal(
    await queries.getPushSubscriptionOwner(anonToOwner),
    undefined,
    "登录后应立即清理匿名订阅"
  );
});

test("订阅/退订共用 endpoint 白名单：只放行厂商推送域", async () => {
  // 动态 import：push.ts 会拉起 db.ts，必须在 before() 设置 DB_PATH 之后加载
  const { isAllowedPushSubscriptionEndpoint: allowed } = await import("../src/lib/push.ts");
  assert.equal(allowed("https://fcm.googleapis.com/fcm/send/x"), true);
  assert.equal(allowed("https://push.services.mozilla.com/x"), true);
  assert.equal(allowed("https://web.push.apple.com/x"), true);
  assert.equal(allowed("https://evil.example.com/x"), false);
  assert.equal(allowed("https://sub.push.services.mozilla.com/x"), false);
  assert.equal(allowed("https://fcm.googleapis.com.evil.com/x"), false);
  assert.equal(allowed("http://fcm.googleapis.com/x"), false);
  assert.equal(allowed("not-a-url"), false);
});

test("ntfy 标题用 RFC 2047 base64 encoded-word：中文不 percent-encode，且不含 CRLF", async () => {
  // push.ts 动态 import 必须在 before() 设置 DB_PATH 之后（同上一条测试）
  const { encodeNtfyTitle } = await import("../src/lib/push.ts");
  const prefix = "=?UTF-8?B?";
  const decode = (encoded: string) =>
    Buffer.from(encoded.slice(prefix.length, -2), "base64").toString("utf8");

  const zh = "线报局：[显卡] 今日精选";
  const encoded = encodeNtfyTitle(zh);
  assert.ok(encoded.startsWith(prefix), `应有 RFC 2047 前缀，实际：${encoded}`);
  assert.ok(encoded.endsWith("?="));
  assert.equal(decode(encoded), zh, "base64 解码后必须还原中文原文");
  assert.equal(encoded.includes("%"), false, "不能再把中文写成 %E4%B8%AD...");
  assert.equal(/[\r\n]/.test(encoded), false, "base64 不含 CRLF，不能引入头注入");

  const ascii = "Weekly digest 2026-12-16";
  const asciiEncoded = encodeNtfyTitle(ascii);
  assert.equal(decode(asciiEncoded), ascii, "ASCII 标题也应正确往返");
  assert.equal(/[\r\n]/.test(asciiEncoded), false);
});

test("订阅密钥材料校验：p256dh 65 字节 0x04 开头、auth 16 字节 base64url", async () => {
  const { isValidPushSubscriptionKeyMaterial: valid, isAllowedPushSubscriptionEndpoint: allowed } =
    await import("../src/lib/push.ts");

  // 真实 Web Push 订阅形状：未压缩 P-256 公钥 65 字节（0x04 || X || Y），auth 16 字节
  const pub = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x7a)]);
  const auth = Buffer.alloc(16, 0x5c);
  const pubUrl = pub.toString("base64url");
  const authUrl = auth.toString("base64url");
  const padded = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

  assert.equal(pubUrl.length, 87);
  assert.equal(authUrl.length, 22);
  assert.equal(valid(pubUrl, authUrl), true, "标准无填充 base64url 应放行");
  assert.equal(valid(padded(pub), padded(auth)), true, "带 = 填充的 base64url 应容忍");

  // p256dh 非法：字符集、长度、首字节
  const badPub = [
    "",
    "not base64url!",
    `${pubUrl.slice(0, -1)}!`,
    `${pubUrl.slice(0, -1)}+`, // 标准 base64 的 + 不在 base64url 字符集
    `${pubUrl.slice(0, -1)}/`, // 标准 base64 的 / 不在 base64url 字符集
    Buffer.alloc(64, 0x04).toString("base64url"), // 64 字节，少 1 字节
    Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x7a), Buffer.from([0x00])]).toString(
      "base64url"
    ), // 66 字节
    Buffer.concat([Buffer.from([0x05]), Buffer.alloc(64, 0x7a)]).toString("base64url"), // 首字节非 0x04
    "A".repeat(513), // 超长输入
    `${pubUrl}==`, // 87 + 2 不是 4 的倍数 / 填充超过规范
  ];
  for (const candidate of badPub) {
    assert.equal(valid(candidate, authUrl), false, `非法 p256dh 应拒绝：${candidate.slice(0, 16)}`);
  }
  // 畸形填充：中途出现 = 或超过规范的两个 =
  assert.equal(valid(`${pubUrl.slice(0, 20)}=${pubUrl.slice(20)}`, authUrl), false);
  assert.equal(valid(`${pubUrl.slice(0, -2)}===`, authUrl), false);

  // auth 非法：长度、字符集、类型
  const badAuth = [
    "",
    Buffer.alloc(15, 0x5c).toString("base64url"),
    Buffer.alloc(17, 0x5c).toString("base64url"),
    `${authUrl.slice(0, -1)}+`,
    `${authUrl.slice(0, 10)}=${authUrl.slice(10)}`,
    null,
    42,
  ];
  for (const candidate of badAuth) {
    assert.equal(valid(pubUrl, candidate), false, `非法 auth 应拒绝：${String(candidate)}`);
  }
  assert.equal(valid(null, authUrl), false);
  assert.equal(valid(undefined, authUrl), false);
  assert.equal(valid(123, authUrl), false);

  // endpoint 仍需 https + 长度上限；/api/push/subscribe 必须接入密钥校验
  assert.equal(allowed("https://fcm.googleapis.com/" + "x".repeat(700)), false);
  assert.equal(allowed("https://fcm.googleapis.com/fcm/send/" + "x".repeat(1200)), false);
  const routeSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/push/subscribe/route.ts"),
    "utf8"
  );
  assert.match(
    routeSrc,
    /isValidPushSubscriptionKeyMaterial\(body\.keys\.p256dh, body\.keys\.auth\)/
  );
  assert.match(routeSrc, /badRequest\("订阅信息不合法"\)/);
});

test("停用通道的在途失败不得把 enabled 复活为 1（bumpPushFail 保留当前 enabled）", async () => {
  await queries.createPushChannel({ name: "在途失败通道", type: "bark", config: "{}" });
  const created = (await queries.getPushChannels()).find((c) => c.name === "在途失败通道");
  assert.ok(created, "新通道应可查到");

  await queries.togglePushChannel(created.id, false);
  const disabled = (await queries.getPushChannels()).find((c) => c.id === created.id);
  assert.equal(disabled?.enabled, 0);
  assert.equal(disabled?.fail_count, 0);

  // 模拟在途 dispatchPost 对已停用通道发送失败后调用 bumpPushFail(id, false)
  await queries.bumpPushFail(created.id, false);
  const after = (await queries.getPushChannels()).find((c) => c.id === created.id);
  assert.equal(after?.enabled, 0, "非致命失败不能把已停用通道静默复活为 1");
  assert.equal(after?.fail_count, 1, "fail_count 仍应增加");

  // 启用通道的致命失败仍应自动停用
  await queries.togglePushChannel(created.id, true);
  await queries.bumpPushFail(created.id, true);
  const fatal = (await queries.getPushChannels()).find((c) => c.id === created.id);
  assert.equal(fatal?.enabled, 0, "致命失败仍应自动停用");
  assert.equal(fatal?.fail_count, 100);
});

/**
 * 用最小 loader 加载真实 /api/push/subscribe route：
 * ratelimit 与 client-ip 走真实实现，DB/鉴权/推送校验用桩。
 * 这样断言落在真实的 clientIp() -> checkLimit() -> rateLimit() 链路上。
 */
async function loadSubscribeRoute() {
  const root = process.cwd();
  const realUrl = (rel: string) => pathToFileURL(path.join(root, rel)).href;
  const reqStub = `
    import { clientIpFromHeaders } from ${JSON.stringify(realUrl("src/lib/client-ip.ts"))};
    export const clientIp = async () =>
      clientIpFromHeaders(new Headers(globalThis.__pushSubHeaders ?? {}));
  `;
  const stubs: Record<string, string> = {
    queries:
      "export const savePushSubscription = async () => {};" +
      "export const deletePushSubscription = async () => {};" +
      "export const getPushSubscriptionOwner = async () => undefined;",
    "user-auth": "export const currentUser = async () => null;",
    push:
      "export const isAllowedPushSubscriptionEndpoint = () => true;" +
      "export const isValidPushSubscriptionKeyMaterial = () => true;",
  };
  const loaderSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'next/server') return nextResolve('next/server.js', context);
      if (specifier === '@/lib/ratelimit') {
        return nextResolve(${JSON.stringify(realUrl("src/lib/ratelimit.ts"))}, context);
      }
      if (specifier === '@/lib/req') {
        return {
          url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(reqStub)}),
          format: 'module',
          shortCircuit: true,
        };
      }
      if (specifier.startsWith('@/lib/')) {
        const stubs = ${JSON.stringify(stubs)};
        const source = stubs[specifier.slice(6)] ?? 'export {};';
        return {
          url: 'data:text/javascript,' + encodeURIComponent(source),
          format: 'module',
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
  const routeUrl = pathToFileURL(path.join(root, "src/app/api/push/subscribe/route.ts")).href;
  return (await import(routeUrl)) as {
    POST: (req: unknown) => Promise<Response>;
    DELETE: (req: unknown) => Promise<Response>;
  };
}

test("未配 TRUST_PROXY 时 11 个不同 XFF 订阅/退订不得被 local 桶误 429", async () => {
  const previous = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;
  const g = globalThis as { __pushSubHeaders?: Record<string, string> };
  const body = {
    endpoint: "https://fcm.googleapis.com/fcm/send/rate-limit-test",
    keys: { p256dh: "p", auth: "a" },
  };
  const makeReq = (xff: string) => ({
    headers: new Headers({ "content-type": "application/json", "x-forwarded-for": xff }),
    json: async () => body,
  });
  try {
    const { POST, DELETE } = await loadSubscribeRoute();
    // client-ip.ts 在 TRUST_PROXY 未设时忽略 XFF 并返回 "local"；
    // 旧实现的 push-sub:local / push-unsub:local 10 次/分钟桶会把第 11 个客户端误 429。
    for (let i = 1; i <= 11; i++) {
      const xff = `203.0.113.${i}`;
      g.__pushSubHeaders = { "x-forwarded-for": xff };
      const res = await POST(makeReq(xff));
      assert.equal(res.status, 200, `第 ${i} 个不同 XFF 订阅请求不应被 local 桶误 429`);
    }
    for (let i = 1; i <= 11; i++) {
      const xff = `198.51.100.${i}`;
      g.__pushSubHeaders = { "x-forwarded-for": xff };
      const res = await DELETE(makeReq(xff));
      assert.equal(res.status, 200, `第 ${i} 个不同 XFF 退订请求不应被订阅占满的 local 桶锁死`);
    }
  } finally {
    delete g.__pushSubHeaders;
    if (previous === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous;
  }
});

test("配了 TRUST_PROXY 时仍保留按真实 IP 的 10 次/分钟订阅限流，且不影响退订桶", async () => {
  const previous = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = "nginx";
  const g = globalThis as { __pushSubHeaders?: Record<string, string> };
  const body = {
    endpoint: "https://fcm.googleapis.com/fcm/send/rate-limit-real-ip",
    keys: { p256dh: "p", auth: "a" },
  };
  const makeReq = (realIp: string) => ({
    headers: new Headers({ "content-type": "application/json", "x-real-ip": realIp }),
    json: async () => body,
  });
  try {
    const { POST, DELETE } = await loadSubscribeRoute();
    for (let i = 1; i <= 10; i++) {
      g.__pushSubHeaders = { "x-real-ip": "192.0.2.77" };
      assert.equal((await POST(makeReq("192.0.2.77"))).status, 200);
    }
    g.__pushSubHeaders = { "x-real-ip": "192.0.2.77" };
    const limited = await POST(makeReq("192.0.2.77"));
    assert.equal(limited.status, 429, "真实 IP 的第 11 次订阅仍应 429");
    assert.ok(Number(limited.headers.get("Retry-After")) >= 1);

    g.__pushSubHeaders = { "x-real-ip": "192.0.2.88" };
    assert.equal((await DELETE(makeReq("192.0.2.88"))).status, 200, "退订不应被订阅桶锁死");
  } finally {
    delete g.__pushSubHeaders;
    if (previous === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous;
  }
});
