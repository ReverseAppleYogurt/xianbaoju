import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  contactChannels,
  groupQrImageSrc,
  isContactEmail,
  isSameOriginGroupQr,
  isGroupNumber,
  isGroupUrl,
} from "../src/lib/contact-channels.ts";
import { safeExternalHref } from "../src/lib/safe-url.ts";
import { isStorableImage } from "../src/lib/post-images.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

test("contactChannels：只返回通过校验的邮箱、群号与 https 群链接", () => {
  const channels = contactChannels({
    email: " service@xianbaoju.com ",
    groupNumber: " 24681357 ",
    groupUrl: " https://qm.qq.com/cgi-bin/qm/qr?k=abc ",
  });

  assert.deepEqual(channels, [
    {
      kind: "email",
      label: "邮箱",
      value: "service@xianbaoju.com",
      href: "mailto:service@xianbaoju.com",
    },
    { kind: "group", label: "QQ群号", value: "24681357" },
    {
      kind: "groupLink",
      label: "群链接",
      value: "https://qm.qq.com/cgi-bin/qm/qr?k=abc",
      href: "https://qm.qq.com/cgi-bin/qm/qr?k=abc",
      external: true,
    },
  ]);
});

test("邮箱：占位值与可污染 mailto 的格式不能进入客服渠道", () => {
  for (const email of ["hello@xianbaoju.com", "contact@xianbaoju.com", "admin@xianbaoju.com"]) {
    assert.equal(isContactEmail(email), true, email);
  }
  for (const email of [
    "not-an-email",
    "a@example.com",
    "a@example.org",
    "a@example.net",
    "a@sub.example.com",
    "a@test.com",
    "you@xianbaoju.com",
    "test@xianbaoju.com",
    "a@x.com?bcc=evil%40evil.com",
    "a@x.com#fragment",
  ]) {
    assert.equal(isContactEmail(email), false, email);
    assert.deepEqual(contactChannels({ email }), [], email);
  }
});

test("QQ群号：5-12 位数字，但拒绝递增与纯重复占位序列", () => {
  assert.equal(isGroupNumber("24681357"), true);
  for (const groupNumber of [
    "1234",
    "1234567890123",
    "12a456",
    "123456",
    "1234567",
    "12345678",
    "123456789",
    "123456789012",
    "11111",
    "888888888888",
  ]) {
    assert.equal(isGroupNumber(groupNumber), false, groupNumber);
    assert.deepEqual(contactChannels({ groupNumber }), [], groupNumber);
  }
});

test("群链接：必须 https 且通过 safeExternalHref，http/javascript 与危险 URL 全部拒绝", () => {
  assert.ok(safeExternalHref("http://qm.qq.com/a")?.startsWith("http://"));
  assert.equal(isGroupUrl("https://qm.qq.com/a"), true);

  for (const groupUrl of [
    "http://qm.qq.com/a",
    "javascript:alert(1)",
    "https://user:pass@qm.qq.com/a",
    "https://127.0.0.1/a",
    "https://qm.qq.com\u0000/a",
  ]) {
    assert.equal(isGroupUrl(groupUrl), false, groupUrl);
    assert.deepEqual(contactChannels({ groupUrl }), [], groupUrl);
  }
});

test("群二维码图片：https + 图片后缀放行，http/IP/非图片/危险 URL 一律拒绝", () => {
  for (const url of [
    " https://qun.qq.com/qr.png ",
    "https://img.example.com/a/b/qrcode.jpeg?t=1",
    "https://cdn.example.com/q.webp#frag",
    "https://x.example.com/q.avif",
    "https://p.qpic.cn/qr/qr.png",
  ]) {
    assert.ok(groupQrImageSrc(url)?.startsWith("https://"), url);
  }

  for (const url of [
    "",
    "   ",
    "http://qun.qq.com/qr.png",
    "javascript:alert(1)",
    "https://user:pass@qun.qq.com/qr.png",
    "https://127.0.0.1/qr.png",
    "https://qun.qq.com/qr.png\u0000",
    "https://qun.qq.com/qr.svg",
    "https://qun.qq.com/page.html",
    "https://qun.qq.com/png",
    "https://qun.qq.com/qr.png.exe",
    // 代理侧 /api/img 会拒的几种：gif（TINY）、非 443 端口、SKIP 关键词路径
    "https://qun.qq.com/q.gif",
    "https://qun.qq.com:8443/qr.png",
    "https://img.example.com/logo/qr.png",
    // 后缀出现在查询参数而非 pathname，不能伪装成图片
    "https://qun.qq.com/page.html?q=qr.png",
  ]) {
    assert.equal(groupQrImageSrc(url), null, url);
  }
});

test("群二维码支持站内同源路径，直接渲染不走代理；协议相对与伪装后缀拒绝", () => {
  for (const src of ["/group-qr.png", "/img/qr.jpeg?v=2", "/qr.webp", "/a/b/q.avif#x"]) {
    assert.equal(groupQrImageSrc(src), src, src);
    assert.equal(isSameOriginGroupQr(src), true, src);
  }
  for (const src of [
    "//evil.com/qr.png",
    "/qr.gif",
    "/qr.svg",
    "/page.html?q=qr.png",
    "/qr.png\u0000",
    "/qr png.png",
  ]) {
    assert.equal(groupQrImageSrc(src), null, src);
  }
  // 反斜杠会被浏览器当协议相对外链解析，绕过 /api/img 代理
  for (const src of ["/\\/evil.com/qr.png", "/\\evil.com/qr.png"]) {
    assert.equal(groupQrImageSrc(src), null, src);
    assert.equal(isSameOriginGroupQr(src), false, src);
  }
  assert.equal(isSameOriginGroupQr("https://qun.qq.com/qr.png"), false);
  assert.equal(isSameOriginGroupQr("//evil.com/qr.png"), false);
  assert.equal(isSameOriginGroupQr("/a".repeat(1025)), false);
});

test("页面放行的二维码 URL 必须能被 /api/img 代理接受，杜绝放行后破图", () => {
  const candidates = [
    "https://qun.qq.com/qr.png",
    "https://img.example.com/a/b/qrcode.jpeg?t=1",
    "https://cdn.example.com/q.webp#frag",
    "https://p.qpic.cn/qr/qr.png",
    "https://qun.qq.com/q.gif",
    "https://qun.qq.com:8443/qr.png",
    "https://img.example.com/logo/qr.png",
  ];
  for (const raw of candidates) {
    const src = groupQrImageSrc(raw);
    // 页面放行的每个 URL，代理侧都必须接受；被拒的则不应渲染出来
    if (src) assert.equal(isStorableImage(src), true, `放行却被代理拒绝: ${raw}`);
  }
});

test("群二维码图片经同源代理展示，站点配置键与页面渲染接线齐备", () => {
  const page = readSource("src/app/(site)/about/group/page.tsx");
  assert.match(page, /groupQrImageSrc\(GROUP_QR_IMAGE\)/);
  assert.match(page, /imgProxyUrl\(qrSource\)/);
  assert.match(page, /isSameOriginGroupQr\(qrSource\)/);
  assert.match(page, /export const dynamic = "force-dynamic"/);
  assert.match(page, /src=\{qrSrc\}/);
  assert.match(page, /eslint-disable-next-line @next\/next\/no-img-element/);
  assert.match(
    readSource("src/lib/site-config.ts"),
    /read\(process\.env\.NEXT_PUBLIC_GROUP_QR_IMAGE\) \|\| "\/group-qr\.jpg"/
  );
  // 内置图片必须真实存在且是 JPEG（源文件扩展名是 png，实际字节为 JPEG，按真实魔数落盘）
  const qr = fs.readFileSync(path.join(ROOT, "public/group-qr.jpg"));
  assert.equal(qr.subarray(0, 3).toString("hex"), "ffd8ff", "二维码必须是 JPEG 魔数");
  assert.ok(qr.length > 10000, "二维码图片不能是空文件/占位图");
});

test("关于页联系我们直接渲染入群二维码，与首页/加群页同口径且无群外链", () => {
  const about = readSource("src/app/(site)/about/page.tsx");
  assert.match(about, /groupQrImageSrc\(GROUP_QR_IMAGE\)/);
  assert.match(about, /imgProxyUrl\(qrSource\)/);
  assert.match(about, /isSameOriginGroupQr\(qrSource\)/);
  assert.match(about, /className="share-qr"/);
  assert.match(about, /src=\{qrSrc\}/);
  assert.match(about, /线报局 QQ 群加群二维码/);
  assert.match(about, /查看加群须知/);
  // 群外链已摘除，关于页不得再出现 qun.qq.com 跳转
  assert.doesNotMatch(about, /qun\.qq\.com/);
});

test("推广佣金说明与最近更新已从公开页移除，footer 不再挂 CPS 链接", () => {
  const about = readSource("src/app/(site)/about/page.tsx");
  const footer = readSource("src/components/footer.tsx");
  assert.doesNotMatch(about, /推广链接与佣金说明|cps-disclosure/);
  assert.doesNotMatch(footer, /cps-disclosure|CPS 披露/);
  // 用户要求两块内容都不在公开页展示：佣金说明与版本日志（最近更新）
  assert.doesNotMatch(about, /最近更新|readChangelog|parseChangelog/);
});

test("空配置不产出任何渠道或占位文案", () => {
  assert.equal(groupQrImageSrc(undefined), null);
  assert.deepEqual(contactChannels({}), []);
  assert.deepEqual(contactChannels({ email: "  ", groupNumber: "\t", groupUrl: "" }), []);
});

test("页脚、关于页、交流群页、smoke 路由与测试注册都已接入", () => {
  for (const source of [
    "src/components/footer.tsx",
    "src/app/(site)/about/page.tsx",
    "src/app/(site)/about/group/page.tsx",
  ]) {
    assert.match(readSource(source), /contactChannels\s*\(/, source);
  }
  assert.match(readSource("scripts/smoke.mjs"), /\["\/about\/group",\s*200\]/);
  assert.match(
    readSource("package.json"),
    /tests\/mail\.test\.ts tests\/contact-channels\.test\.ts/
  );
});

test("页脚群入口：仅配群号或二维码时仍有站内扫码进群，且不输出群外链", () => {
  const footer = readSource("src/components/footer.tsx");
  assert.match(footer, /groupQrImageSrc\(GROUP_QR_IMAGE\)/);
  assert.match(footer, /isGroupNumber\(GROUP_NUMBER\)/);
  assert.match(footer, /channel\.kind === "groupLink"/);
  assert.match(footer, /channels\.filter\(\(channel\) => channel\.kind !== "groupLink"\)/);
  assert.match(footer, /<Link href="\/about\/group">扫码进群<\/Link>/);
  assert.doesNotMatch(footer, /qm\.qq\.com/);

  // 只配群号（无二维码、无群链接）：群号校验通过，入口仍需渲染
  const groupNumberOnly = contactChannels({ groupNumber: "24681357" });
  assert.equal(groupQrImageSrc(""), null);
  assert.equal(isGroupNumber("24681357"), true);
  assert.deepEqual(
    groupNumberOnly.map((channel) => channel.kind),
    ["group"]
  );

  // 只配二维码（无群号、无群链接）：默认站内二维码校验通过，入口仍需渲染
  assert.equal(groupQrImageSrc("/group-qr.jpg"), "/group-qr.jpg");
  assert.deepEqual(contactChannels({}), []);

  // 即使配了合法 https 群链接，群外链也被页脚过滤，不进入 href 输出
  const withGroupLink = contactChannels({
    groupUrl: "https://qm.qq.com/cgi-bin/qm/qr?k=abc",
  });
  assert.equal(
    withGroupLink.some((channel) => channel.kind === "groupLink"),
    true
  );
  assert.deepEqual(
    withGroupLink.filter((channel) => channel.kind !== "groupLink"),
    []
  );
});

test("登录页已登录跳转续传安全 next，空/非法 next 仍回 /favorites", () => {
  const login = readSource("src/app/(site)/login/page.tsx");
  assert.match(
    login,
    /if \(user\) redirect\(safeNext\(sp\.next\) === "\/" \? "\/favorites" : safeNext\(sp\.next\)\)/
  );
});
