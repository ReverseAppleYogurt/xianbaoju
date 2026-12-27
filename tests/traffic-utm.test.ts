/**
 * 流量提升 UTM 归因：纯函数 + 源码接线契约（零 DB / 零网络）。
 * 只新增用例，不改动任何既有锁定断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { withEntryUtm, withShareUtm } from "../src/lib/share.ts";
import { postQrDataUrl, postShareUrl } from "../src/lib/post-share.ts";
import { normalizeSubscribeChannel } from "../src/lib/stat-collect.ts";

const ROOT = resolve(import.meta.dirname, "..");
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

test("withEntryUtm：三参数写入 utm_source / utm_medium / utm_campaign=share", () => {
  const out = withEntryUtm("https://xianbaoju.com/p/1?keep=1", "system_share", "post");
  const parsed = new URL(out);
  assert.equal(parsed.origin, "https://xianbaoju.com");
  assert.equal(parsed.pathname, "/p/1");
  assert.equal(parsed.searchParams.get("keep"), "1");
  assert.equal(parsed.searchParams.get("utm_source"), "system_share");
  assert.equal(parsed.searchParams.get("utm_medium"), "post");
  assert.equal(parsed.searchParams.get("utm_campaign"), "share");

  const overwritten = new URL(
    withEntryUtm(
      "http://example.com/a?utm_source=old&utm_medium=old&utm_campaign=old",
      "qr_post",
      "qr"
    )
  );
  assert.equal(overwritten.protocol, "http:");
  assert.equal(overwritten.searchParams.get("utm_source"), "qr_post");
  assert.equal(overwritten.searchParams.get("utm_medium"), "qr");
  assert.equal(overwritten.searchParams.get("utm_campaign"), "share");
});

test("withEntryUtm：非法协议与坏 URL 一律拒绝，与 withShareUtm 同口径", () => {
  for (const bad of [
    "",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "/relative/path",
    "not-a-url",
  ]) {
    assert.equal(withEntryUtm(bad, "qr_post", "post"), "", `应拒绝 ${bad}`);
  }
  assert.equal(
    withShareUtm("https://xianbaoju.com/p/1", "wechat", "social"),
    "https://xianbaoju.com/p/1?utm_source=wechat&utm_medium=social&utm_campaign=share"
  );
});

test("postShareUrl：缺省 source 形态逐字不变，传入 source 追加 UTM", () => {
  assert.equal(postShareUrl(1), "https://xianbaoju.com/p/1");
  assert.equal(postShareUrl(123456), "https://xianbaoju.com/p/123456");
  for (const bad of [0, -1, 1.5, NaN, Infinity]) {
    assert.equal(postShareUrl(bad, "qr_post"), "", `非法 id ${String(bad)} 必须返回空串`);
  }
  const tracked = new URL(postShareUrl(1, "qr_post"));
  assert.equal(tracked.origin, "https://xianbaoju.com");
  assert.equal(tracked.pathname, "/p/1");
  assert.equal(tracked.searchParams.get("utm_source"), "qr_post");
  assert.equal(tracked.searchParams.get("utm_medium"), "post");
  assert.equal(tracked.searchParams.get("utm_campaign"), "share");
  assert.equal(postShareUrl(1, "system_share").includes("utm_source=system_share"), true);
  // 非白名单 source 不追加参数，避免把任意 query 内容带进分享链接
  assert.equal(postShareUrl(1, "javascript:alert(1)"), "https://xianbaoju.com/p/1");
});

test("post-share-extras：系统分享与帖子二维码分别传 system_share / qr_post", () => {
  const extras = readSrc("src/components/post-share-extras.tsx");
  assert.ok(extras.includes('postQrDataUrl(postId, "qr_post")'));
  assert.ok(extras.includes('postShareUrl(postId, "system_share")'));
  const qr = postQrDataUrl(42, "qr_post");
  assert.ok(qr.startsWith("data:image/svg+xml,"));
  assert.notEqual(qr, postQrDataUrl(42));
});

test("订阅 channel 白名单归一：trim / 小写 / 下划线转连字符，非法返回空串", () => {
  assert.equal(normalizeSubscribeChannel("  QR_Post "), "qr-post");
  assert.equal(normalizeSubscribeChannel("system_share"), "system-share");
  assert.equal(normalizeSubscribeChannel("weibo"), "weibo");
  assert.equal(normalizeSubscribeChannel("a1-b2"), "a1-b2");
  assert.equal(normalizeSubscribeChannel("a".repeat(64)), "a".repeat(64));
  for (const bad of [
    "",
    "-bad",
    "Bad?",
    "a b",
    "a".repeat(65),
    "javascript:alert(1)",
    null,
    undefined,
  ]) {
    assert.equal(normalizeSubscribeChannel(bad), "", `应拒绝 ${String(bad)}`);
  }
});

test("订阅表单与 action 接线：隐藏字段透传 + 白名单校验 + 无 PII 日志 + SMTP 降级不变", () => {
  const form = readSrc("src/app/(site)/subscribe/form.tsx");
  const actions = readSrc("src/app/(site)/subscribe/actions.ts");
  assert.ok(form.includes('name="channel"'));
  assert.ok(form.includes('new URLSearchParams(window.location.search).get("utm_source")'));
  assert.ok(form.includes("normalizeSubscribeChannel"));
  assert.ok(actions.includes('normalizeSubscribeChannel(formData.get("channel"))'));
  assert.ok(actions.includes("subscribeEmail(email, channel)"));
  assert.ok(actions.includes("if (!mailConfigured())"));
  assert.ok(!/console\.(?:log|warn|error)\([^)]*email/i.test(actions));
});
