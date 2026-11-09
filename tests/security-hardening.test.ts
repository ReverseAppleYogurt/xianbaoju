import test from "node:test";
import assert from "node:assert/strict";
import { buildCsp, cspDisabledReason, cspEnabled } from "../src/lib/csp.ts";
import { escapeXml } from "../src/lib/html.ts";
import { imgProxyUrl, signImageUrl, verifyImageSig } from "../src/lib/img-proxy.ts";
import { isSafeColor, safeColor, safeExternalHref } from "../src/lib/safe-url.ts";

// 自给密钥：自托管 runner 可能预设 NODE_ENV=production，不能依赖外部环境
process.env.IMG_PROXY_SECRET ??= "test-img-secret";

test("CSP 未启用时有可断言原因，Trusted Types 只在显式开关下生效", () => {
  assert.equal(cspDisabledReason({ NODE_ENV: "production" }), null);
  assert.equal(cspDisabledReason({ NODE_ENV: "development" }), "dev-hmr");
  assert.equal(cspDisabledReason({}), "not-production");
  assert.equal(cspEnabled({ CSP_ENFORCE: "1" }), true);
  assert.ok(!buildCsp("abc").includes("require-trusted-types-for"));
  assert.match(buildCsp("abc", { trustedTypes: true }), /require-trusted-types-for 'script'/);
});

test("escapeXml 清掉 XML 非法控制字符与孤立代理项", () => {
  assert.equal(escapeXml("a<b>&c"), "a&lt;b&gt;&amp;c");
  const dirty = `ti\u0001tle\u000b<tag>\ud800`;
  const clean = escapeXml(dirty);
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(clean));
  assert.ok(!clean.includes("\ud800"));
  assert.ok(clean.includes("&lt;tag&gt;"));
});

test("图片代理 URL 签名可验证，且不会被任意 URL 冒用", () => {
  const raw = "https://new-cdn.example.com/p/1.jpg";
  const url = imgProxyUrl(raw);
  assert.ok(url.startsWith("/api/img?u="));
  const parsed = new URL(url, "http://localhost");
  assert.equal(parsed.searchParams.get("u"), raw);
  assert.ok(verifyImageSig(raw, parsed.searchParams.get("s") ?? ""));
  assert.ok(!verifyImageSig(raw, "deadbeef"));
  assert.ok(!verifyImageSig(`${raw}x`, parsed.searchParams.get("s") ?? ""));
  assert.equal(signImageUrl(raw).length, 32);
});

test("写入层 URL 归一化：无斜杠写法不会以原始形态入库", () => {
  assert.equal(safeExternalHref("https:jd.com/a"), "https://jd.com/a");
  assert.equal(safeExternalHref("javascript:alert(1)"), null);
});

test("颜色黑名单不误伤现代 CSS 颜色", () => {
  for (const value of ["rgb(30 41 59 / 0.9)", "hsl(210deg 60% 50%)", "var(--x, red)"]) {
    assert.equal(isSafeColor(value), true, `应放行：${value}`);
  }
  for (const value of ["red; background:url(https://evil/x)", "</style><script>"]) {
    assert.equal(isSafeColor(value), false, `应拒绝：${value}`);
    assert.equal(safeColor(value), "#1677ff");
  }
});
