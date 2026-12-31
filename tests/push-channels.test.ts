/**
 * 推送通道（站长级 config）与 Web Push 端到端契约的回归测试。
 *
 * 纯函数 + 源码契约断言，不依赖网络、DB 或真实推送服务：
 * - 通道过滤条件错一次就是全量误推或全量静默；
 * - SSRF 白名单、订阅密钥校验、SW 重订阅与 VAPID 口径涉及安全与可用性，
 *   无法在本机真发，用可证伪的源码锚点锁住最终实现。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const push = await import("../src/lib/push.ts");
type PushChannel = import("../src/lib/types.ts").PushChannel;
type FeedPost = import("../src/lib/types.ts").FeedPost;

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const pushSrc = read("src/lib/push.ts");

/** 提取顶层 export function 的源码，用于可证伪的源码契约断言 */
function functionSource(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `缺少 ${signature}`);
  const end = src.indexOf("\n}", start + signature.length);
  assert.ok(end > start, `未找到 ${signature} 的函数结束`);
  return src.slice(start, end + 2);
}

function channel(config: Record<string, unknown>, type = "bark", name = "测试通道"): PushChannel {
  return {
    id: 1,
    user_id: 0,
    name,
    type,
    config: JSON.stringify(config),
    enabled: 1,
    fail_count: 0,
    created_at: "",
  };
}

function post(partial: Partial<FeedPost> = {}): FeedPost {
  return {
    id: 1,
    channel_id: 1,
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
    ...partial,
  };
}

test("isAllowedPushChannelType 只放行 6 种通道类型", () => {
  for (const type of ["bark", "ntfy", "dingtalk", "feishu", "wecom", "webpush"]) {
    assert.equal(push.isAllowedPushChannelType(type), true, `应放行 ${type}`);
  }
  for (const type of ["email", "sms", "BARK", "constructor", "toString", ""]) {
    assert.equal(push.isAllowedPushChannelType(type), false, `应拒绝 ${type}`);
  }
});

test("assertPushChannelConfig 按类型校验必填字段，且不带 type 时向后兼容", async () => {
  // 使用公网 IP 字面量避免任何 DNS 查询（assertPublicUrlDeep 对 IP 直接返回）
  const webhook = "https://8.8.8.8/hook";
  await assert.rejects(push.assertPushChannelConfig({}, "bark"), /缺少 key/);
  await assert.doesNotReject(() => push.assertPushChannelConfig({ key: "device-key" }, "bark"));

  await assert.rejects(push.assertPushChannelConfig({}, "ntfy"), /缺少 topic/);
  await assert.doesNotReject(() => push.assertPushChannelConfig({ topic: "zhxb" }, "ntfy"));

  for (const type of ["dingtalk", "feishu", "wecom"]) {
    await assert.rejects(push.assertPushChannelConfig({}, type), /缺少 webhook/);
    await assert.rejects(
      push.assertPushChannelConfig({ webhook: 12345 }, type),
      /缺少 webhook/,
      `${type} 的非字符串 webhook 必须拒绝`
    );
    await assert.doesNotReject(() => push.assertPushChannelConfig({ webhook }, type));
  }

  await assert.doesNotReject(() => push.assertPushChannelConfig({}, "webpush"));
  await assert.doesNotReject(() => push.assertPushChannelConfig({}), "无 type 参数保持兼容");
  // 未知类型不因必填字段检查而误拒（由 isAllowedPushChannelType 在上层拦截）
  await assert.doesNotReject(() => push.assertPushChannelConfig({}, "unknown"));
});

test("assertPushChannelConfig 对 127.0.0.1 webhook 仍 reject（SSRF 防护不回退）", async () => {
  const previous = process.env.ALLOW_PRIVATE_SOURCES;
  try {
    // 即使采集入口的私网开关被打开，推送通道也必须保持默认 fail-closed
    process.env.ALLOW_PRIVATE_SOURCES = "1";
    await assert.rejects(
      push.assertPushChannelConfig({ webhook: "http://127.0.0.1/hook" }, "dingtalk"),
      /不允许指向内网地址/
    );
    await assert.rejects(
      push.assertPushChannelConfig({ server: "http://127.0.0.1" }, "bark"),
      /不允许指向内网地址/
    );
  } finally {
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = previous;
  }
});

test("matchesPushChannel：channelSlug 命中/不命中与 minPrice 边界", () => {
  assert.equal(push.matchesPushChannel(channel({ channelSlug: "yaya" }), post()), true);
  assert.equal(
    push.matchesPushChannel(channel({ channelSlug: "yaya" }), post({ channel_slug: "shuma" })),
    false
  );

  // minPrice: 0 必须作为有效门槛生效，不能被当成空值跳过
  assert.equal(push.matchesPushChannel(channel({ minPrice: 0 }), post({ price: 0 })), true);
  assert.equal(push.matchesPushChannel(channel({ minPrice: 0 }), post({ price: -1 })), false);
  assert.equal(push.matchesPushChannel(channel({ minPrice: 10 }), post({ price: 10 })), true);
  assert.equal(push.matchesPushChannel(channel({ minPrice: 10 }), post({ price: 9.99 })), false);

  // 非法字符串不能静默放过，按不匹配处理
  for (const bad of ["abc", "Infinity", "-Infinity", "NaN"]) {
    assert.equal(
      push.matchesPushChannel(channel({ minPrice: bad }), post({ price: 100 })),
      false,
      `非法 minPrice=${bad} 必须拒绝`
    );
  }
  // 无价格帖在有 minPrice 时不命中
  assert.equal(push.matchesPushChannel(channel({ minPrice: 10 }), post({ price: null })), false);
  assert.equal(push.matchesPushChannel(channel({ minPrice: 0.01 }), post({ price: null })), false);
});

test("matchesPushChannel：keywords 逗号/空格分隔、大小写不敏感，多条件 AND", () => {
  assert.equal(push.matchesPushChannel(channel({ keywords: "纸巾,抽纸" }), post()), true);
  assert.equal(
    push.matchesPushChannel(
      channel({ keywords: "纸巾, 抽纸 GPU" }),
      post({ title: "rtx 5090 gpu 到货" })
    ),
    true
  );
  assert.equal(
    push.matchesPushChannel(channel({ keywords: "纸巾,抽纸" }), post({ title: "显卡好价" })),
    false
  );

  const all = channel({ channelSlug: "yaya", minPrice: 10, keywords: "纸巾,抽纸" });
  assert.equal(push.matchesPushChannel(all, post({ channel_slug: "yaya", price: 20 })), true);
  assert.equal(push.matchesPushChannel(all, post({ channel_slug: "shuma", price: 20 })), false);
  assert.equal(push.matchesPushChannel(all, post({ channel_slug: "yaya", price: 5 })), false);
  assert.equal(
    push.matchesPushChannel(all, post({ channel_slug: "yaya", price: 20, title: "显卡好价" })),
    false
  );
});

test("buildPushTestPayload 带 [测试] 标题、通道名与类型，并按配置附带 keywords", () => {
  const plain = push.buildPushTestPayload(channel({}, "dingtalk", "我的钉钉群"));
  assert.match(plain.title, /\[测试\]/);
  assert.match(plain.body, /我的钉钉群/);
  assert.match(plain.body, /dingtalk/);
  assert.equal(plain.body.includes("关键词："), false);

  const withKeywords = push.buildPushTestPayload(
    channel({ keywords: "纸巾,抽纸" }, "feishu", "飞书群")
  );
  assert.match(withKeywords.body, /关键词：纸巾,抽纸/);
  assert.match(withKeywords.body, /飞书群（feishu）/);

  const blankKeywords = push.buildPushTestPayload(
    channel({ keywords: "   " }, "bark", "我的 iPhone")
  );
  assert.equal(blankKeywords.body.includes("关键词："), false);
});

test("sendToChannel 覆盖 6 种类型，dispatchPost 先过 matchesPushChannel 再发送", () => {
  const sendToChannel = functionSource(pushSrc, "export async function sendToChannel");
  for (const [type, fn] of [
    ["bark", "sendBark"],
    ["ntfy", "sendNtfy"],
    ["dingtalk", "sendDingtalk"],
    ["feishu", "sendFeishu"],
    ["wecom", "sendWecom"],
    ["webpush", "sendWebpush"],
  ]) {
    assert.match(sendToChannel, new RegExp(`case "${type}":\\s*return ${fn}\\(`));
  }
  assert.match(sendToChannel, /default:\s*throw new Error\(`未知通道类型：\$\{channel\.type\}`\)/);

  const dispatchPost = functionSource(pushSrc, "export async function dispatchPost");
  assert.match(dispatchPost, /if \(!matchesPushChannel\(channel, post\)\) continue;/);
  assert.match(dispatchPost, /await sendToChannel\(channel, payload, post\);/);
  assert.ok(
    dispatchPost.indexOf("matchesPushChannel(channel, post)") <
      dispatchPost.indexOf("sendToChannel(channel, payload, post)"),
    "过滤必须先于发送"
  );
});

test("sendWebpush 的 endpoint/密钥白名单、10s 超时、authFailed 与 absolute 兜底", () => {
  const sendWebpush = functionSource(pushSrc, "async function sendWebpush");
  assert.match(sendWebpush, /isAllowedPushSubscriptionEndpoint\(sub\.endpoint\)/);
  assert.match(sendWebpush, /isValidPushSubscriptionKeyMaterial\(sub\.p256dh, sub\.auth\)/);
  assert.match(sendWebpush, /timeout: 10_000/);
  assert.match(sendWebpush, /\blet authFailed = 0\b/);
  assert.match(sendWebpush, /if \(status === 401 \|\| status === 403\) authFailed\+\+/);
  assert.match(sendWebpush, /if \(authFailed > 0\)/);

  const absolute = functionSource(pushSrc, "function absolute");
  assert.match(absolute, /https:\/\/xianbaoju\.com/);
  assert.match(
    absolute,
    /NEXT_PUBLIC_SITE_URL \|\| process\.env\.SITE_URL \|\| "https:\/\/xianbaoju\.com"/
  );
});

test("public/sw.js 包含 pushsubscriptionchange 重订阅与 b64url 密钥编码", () => {
  const sw = read("public/sw.js");
  assert.match(sw, /pushsubscriptionchange/);
  assert.match(sw, /pushManager\.subscribe\(/);
  assert.match(sw, /\/api\/push\/subscribe/);
  assert.match(sw, /function b64url\(/);
  assert.match(sw, /b64url\(p256dh\), auth: b64url\(auth\)/);
});

test("退订与测试路由复用核心校验函数", () => {
  const subscribeRoute = read("src/app/api/push/subscribe/route.ts");
  const del = functionSource(subscribeRoute, "export async function DELETE");
  assert.match(del, /isValidPushSubscriptionKeyMaterial\(body\.keys\.p256dh, body\.keys\.auth\)/);
  assert.match(del, /isAllowedPushSubscriptionEndpoint\(body\.endpoint\)/);

  const testRoute = read("src/app/api/push/test/route.ts");
  assert.match(testRoute, /isAllowedPushChannelType\(body\.type\)/);
  assert.match(testRoute, /buildPushTestPayload\(channel\)/);
  assert.match(testRoute, /assertPushChannelConfig\(cfg, body\.type\)/);
});

test("VAPID 公钥在设置页、后台推送页与 push.ts 三处同序取值", () => {
  const ordered = "process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY";
  const reversed = "process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY";
  for (const rel of [
    "src/app/(site)/settings/notify/page.tsx",
    "src/app/admin/(protected)/push/page.tsx",
    "src/lib/push.ts",
  ]) {
    const src = read(rel);
    assert.ok(src.includes(ordered), `${rel} 必须以 VAPID_PUBLIC_KEY 优先的顺序取值`);
    assert.equal(src.includes(reversed), false, `${rel} 不得把两个公钥变量顺序写反`);
  }
});

test("/push 页面更新为现行口径，保留 6 个通道卡片锚点", () => {
  const page = read("src/app/(site)/push/page.tsx");
  const compact = page.replace(/\s+/g, "");
  assert.doesNotMatch(page, /通道级的关键词过滤、免打扰与消息合并仍未提供/);
  assert.match(page, /确认邮件/);
  assert.ok(compact.includes("不足8条用最新线报补齐"), "保留每日精选邮件补齐口径");
  assert.match(page, /站长在后台启用 Web Push/);

  const ids = [...page.matchAll(/^\s*id: "([a-z]+)",$/gm)].map((m) => m[1]);
  assert.deepEqual(ids, ["webpush", "bark", "ntfy", "dingtalk", "feishu", "wecom"]);
});

/* ------------------- 类型化错误 / 加签 / 厂商业务码 / 静默跳过（追加） ------------------- */

test("signDingtalkUrl：空 secret 原样返回、保留原 query、timestamp/sign 与独立 HMAC oracle 一致、非法 webhook 抛 fatal", () => {
  const base = "https://oapi.dingtalk.com/robot/send?access_token=abc";
  assert.equal(push.signDingtalkUrl(base, ""), base);
  assert.equal(push.signDingtalkUrl(base, "   "), base);

  const nowMs = 1700000000123;
  const secret = "SEC-test-secret";
  const signed = push.signDingtalkUrl(
    "https://oapi.dingtalk.com/robot/send?a=1&access_token=abc",
    secret,
    nowMs
  );
  const url = new URL(signed);
  assert.equal(url.searchParams.get("a"), "1", "原有 query 必须保留");
  assert.equal(url.searchParams.get("access_token"), "abc", "原有 access_token 必须保留");
  assert.equal(url.searchParams.get("timestamp"), String(nowMs));

  // 独立 oracle：不与被测函数互相证明
  const expected = createHmac("sha256", secret).update(`${nowMs}\n${secret}`).digest("base64");
  assert.equal(url.searchParams.get("sign"), expected);
  // 标准 base64 解码后应与独立计算的 digest 字节一致（确认 URL 编码没破坏 + / =）
  assert.deepEqual(
    Buffer.from(url.searchParams.get("sign") ?? "", "base64"),
    createHmac("sha256", secret).update(`${nowMs}\n${secret}`).digest()
  );

  assert.throws(
    () => push.signDingtalkUrl("not-a-url", secret, nowMs),
    (err: unknown) =>
      err instanceof push.PushChannelError && (err as { fatal?: boolean }).fatal === true
  );
});

test("signFeishuBody：空白 secret 返回 null，秒级 timestamp 与独立 HMAC oracle 一致", () => {
  assert.equal(push.signFeishuBody(""), null);
  assert.equal(push.signFeishuBody("   "), null);

  const nowMs = 1700000000123;
  const secret = "feishu-secret";
  const result = push.signFeishuBody(secret, nowMs);
  assert.deepEqual(result, {
    // 飞书官方公式：`${timestampSec}\n${secret}` 是 HMAC 密钥，消息为空串（与钉钉相反）
    sign: createHmac("sha256", `1700000000\n${secret}`).update("").digest("base64"),
    timestamp: "1700000000",
  });

  // 另一组独立 timestamp/secret 的 oracle（独立计算，不走 signFeishuBody）
  const ts2 = "1735689600";
  const secret2 = "another-feishu-key#123";
  const result2 = push.signFeishuBody(secret2, 1735689600456);
  assert.equal(result2?.timestamp, ts2);
  assert.equal(
    result2?.sign,
    createHmac("sha256", `${ts2}\n${secret2}`).update("").digest("base64")
  );
});

test("findVendorError：钉钉/企微读 errcode、飞书读 code 或 StatusCode，致命码集合分类正确", () => {
  assert.equal(push.findVendorError("dingtalk", JSON.stringify({ errcode: 0 })), null);
  assert.deepEqual(
    push.findVendorError("dingtalk", JSON.stringify({ errcode: 310000, errmsg: "sign not match" })),
    { code: 310000, message: "sign not match", fatal: true }
  );
  assert.equal(push.findVendorError("dingtalk", JSON.stringify({ errcode: 40014 }))?.fatal, true);
  assert.equal(push.findVendorError("dingtalk", JSON.stringify({ errcode: 9999 }))?.fatal, false);

  assert.equal(push.findVendorError("feishu", JSON.stringify({ code: 0 })), null);
  assert.equal(push.findVendorError("feishu", JSON.stringify({ code: 19021 }))?.fatal, true);
  assert.equal(push.findVendorError("feishu", JSON.stringify({ StatusCode: 0 })), null);
  assert.equal(push.findVendorError("feishu", JSON.stringify({ StatusCode: 19021 }))?.fatal, true);

  assert.equal(push.findVendorError("wecom", JSON.stringify({ errcode: 0 })), null);
  assert.equal(push.findVendorError("wecom", JSON.stringify({ errcode: 93000 }))?.fatal, true);

  assert.equal(push.findVendorError("dingtalk", "ok"), null);
  assert.equal(push.findVendorError("bark", JSON.stringify({ errcode: 310000 })), null);
});

test("isFatalPushError：PushChannelError 透传 fatal，普通错误回落 HTTP 401/403/404，429 与超时不致命", () => {
  assert.equal(push.isFatalPushError(new push.PushChannelError("x", { fatal: true })), true);
  assert.equal(push.isFatalPushError(new push.PushChannelError("x", { fatal: false })), false);
  assert.equal(push.isFatalPushError(new Error("Bark HTTP 429")), false);
  assert.equal(push.isFatalPushError(new Error("HTTP 403")), true);
  assert.equal(push.isFatalPushError(new Error("钉钉 HTTP 404")), true);
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  assert.equal(push.isFatalPushError(timeout), false);
  assert.equal(push.isFatalPushError(null), false);
});

test("isSilentSkipResult：仅 webpush 结构化结果 delivered===0 视为静默跳过，void/undefined 不算", () => {
  assert.equal(
    push.isSilentSkipResult({ total: 1, attempted: 0, skipped: 1, delivered: 0, failed: 0 }),
    true
  );
  assert.equal(
    push.isSilentSkipResult({ total: 1, attempted: 1, skipped: 0, delivered: 1, failed: 0 }),
    false
  );
  assert.equal(push.isSilentSkipResult(undefined), false);
  assert.equal(push.isSilentSkipResult(null), false);
});

test("assertPushChannelConfig 类型校验：keywords/channelSlug/minPrice/secret/atAll 非法必须拒绝", async () => {
  const webhook = "https://8.8.8.8/hook";
  await assert.rejects(push.assertPushChannelConfig({ keywords: 123 }), /keywords 必须是字符串/);
  await assert.rejects(
    push.assertPushChannelConfig({ channelSlug: 5 }, "dingtalk"),
    /channelSlug 必须是字符串/
  );
  await assert.rejects(
    push.assertPushChannelConfig({ minPrice: "abc" }),
    /minPrice 必须是非负数字/
  );
  await assert.rejects(push.assertPushChannelConfig({ minPrice: -1 }), /minPrice 必须是非负数字/);
  await assert.rejects(
    push.assertPushChannelConfig({ secret: 123 }, "dingtalk"),
    /secret 必须是字符串/
  );
  await assert.rejects(
    push.assertPushChannelConfig({ webhook, secret: "s" }, "bark"),
    /缺少 key|secret 仅支持钉钉\/飞书加签/
  );
  await assert.rejects(
    push.assertPushChannelConfig({ secret: "s" }, "bark"),
    /secret 仅支持钉钉\/飞书加签/
  );
  await assert.rejects(
    push.assertPushChannelConfig({ webhook, atAll: "yes" }, "dingtalk"),
    /atAll 必须是布尔值/
  );

  await assert.doesNotReject(() =>
    push.assertPushChannelConfig({ webhook, keywords: "纸巾", minPrice: 0 }, "dingtalk")
  );
  await assert.doesNotReject(() =>
    push.assertPushChannelConfig({ webhook, secret: "s" }, "dingtalk")
  );
  await assert.doesNotReject(() =>
    push.assertPushChannelConfig({ webhook, secret: "s" }, "feishu")
  );
  await assert.doesNotReject(() =>
    push.assertPushChannelConfig({ webhook, atAll: true }, "dingtalk")
  );
  await assert.doesNotReject(() =>
    push.assertPushChannelConfig({ webhook, atAll: "0", secret: "   " }, "wecom")
  );
});

test("matchesPushChannel 脏配置绝不抛错：minPrice:0 对无价格帖不命中，非字符串 keywords/channelSlug 不命中", () => {
  assert.equal(push.matchesPushChannel(channel({ minPrice: 0 }), post({ price: null })), false);
  assert.equal(push.matchesPushChannel(channel({ keywords: 123 }), post()), false);
  assert.equal(push.matchesPushChannel(channel({ channelSlug: 5 }), post()), false);
  assert.equal(push.matchesPushChannel(channel({ keywords: { a: 1 } }), post()), false);
  assert.equal(push.matchesPushChannel(channel({ minPrice: "abc" }), post({ price: 100 })), false);
  assert.equal(push.matchesPushChannel(channel({ minPrice: -1 }), post({ price: 100 })), false);
  assert.equal(push.matchesPushChannel(channel({ keywords: "抽纸" }), post()), true);
});

test("mdSafePushText：保留下划线不破坏关键词校验，仍转义 markdown 链接/图片/强调", () => {
  const safe = push.mdSafePushText("100_元 [a](b) ![img](x) **粗**");
  assert.ok(safe.includes("100_元"), "下划线不得被转义成 100\\_元");
  assert.equal(safe.includes("\\_"), false);
  assert.ok(safe.includes("\\[a\\]\\(b\\)"), "链接方括号/圆括号必须转义");
  assert.ok(safe.includes("!\\[img\\]\\(x\\)"), "图片标记必须被转义破坏");
  assert.ok(safe.includes("\\*\\*粗\\*\\*"), "强调星号必须转义");
  assert.doesNotMatch(pushSrc, /\\_/, "push.ts 源码中不得再出现转义下划线的正则片段");
});

test("源码契约：dispatchPost 静默跳过不记成功、失败走 isFatalPushError、加签与厂商错误码已接线", () => {
  const dispatch = functionSource(pushSrc, "export async function dispatchPost");
  const sendStmt = "await sendToChannel(channel, payload, post);";
  const skipStmt = "if (isSilentSkipResult(result)) continue;";
  const sentStmt = "sent++;";
  assert.ok(dispatch.includes(sendStmt), "dispatchPost 必须保留发送锚点");
  assert.ok(dispatch.includes(skipStmt), "dispatchPost 必须识别静默跳过");
  assert.ok(
    dispatch.indexOf(sendStmt) < dispatch.indexOf(skipStmt) &&
      dispatch.indexOf(skipStmt) < dispatch.indexOf(sentStmt),
    "静默跳过判断必须在发送之后、sent++ 之前"
  );
  assert.match(dispatch, /isFatalPushError\(err\)/, "失败分类必须走类型化 isFatalPushError");
  assert.doesNotMatch(dispatch, /\/HTTP 4\\d\\d\|401\|403\|404\//, "不得退回旧的正则分类");
  assert.match(dispatch, /parseChannelPolicy\(parseConfig\(channel\)\)/);

  const webpush = functionSource(pushSrc, "async function sendWebpush");
  assert.match(webpush, /delivered: ok/, "sendWebpush 必须返回结构化 delivered 字段");
  assert.match(webpush, /attempted === 0/);
  assert.match(
    webpush,
    /DELETE FROM push_subscriptions WHERE endpoint = \? AND p256dh = \? AND auth = \?/,
    "404/410 删除订阅必须按三元组精确匹配"
  );
  assert.match(webpush, /new PushChannelError\(/, "sendWebpush 失败必须抛类型化错误");

  const dingtalk = functionSource(pushSrc, "async function sendDingtalk");
  assert.match(dingtalk, /signDingtalkUrl\(/);
  assert.match(dingtalk, /isAtAll: true/);

  const feishu = functionSource(pushSrc, "async function sendFeishu");
  assert.match(feishu, /signFeishuBody\(/);
  assert.match(feishu, /<at user_id="all">所有人<\/at>/);

  const postJsonSrc = functionSource(pushSrc, "async function postJson");
  assert.match(postJsonSrc, /findVendorError\(/);
  assert.match(postJsonSrc, /new PushChannelError\(/, "HTTP 非 2xx 必须抛类型化错误");
  assert.match(postJsonSrc, /res\.text\(\)/, "必须读取响应体识别厂商业务码");
});
