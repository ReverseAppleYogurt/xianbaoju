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
