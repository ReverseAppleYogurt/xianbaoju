import test from "node:test";
import assert from "node:assert/strict";
import { buildCsp, cspEnabled } from "../src/lib/csp.ts";
import {
  isSafeColor,
  isSafeExternalHref,
  isSafeSlug,
  safeColor,
  safeExternalHref,
} from "../src/lib/safe-url.ts";

test("外链协议白名单：只放行结构合法的 http(s) 绝对地址", () => {
  assert.equal(isSafeExternalHref("https://u.jd.com/abc?x=1"), true);
  assert.equal(isSafeExternalHref("http://example.com/a"), true);
  assert.equal(safeExternalHref("https://jd.com")?.startsWith("https://jd.com/"), true);

  for (const bad of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example.com/x",
    "https://user:pass@jd.com/",
    "https://jd.com/\nalert(1)",
    "https://jd.com/\u0000x",
    "https://127.0.0.1/",
    "/p/1",
    "",
    "x".repeat(3000),
  ]) {
    assert.equal(safeExternalHref(bad), null, `应拒绝：${JSON.stringify(bad)}`);
  }
});

test("CSS 颜色兜底：拒绝注入额外声明 / url() 外带", () => {
  assert.equal(isSafeColor("#1677ff"), true);
  assert.equal(isSafeColor("rgb(1, 2, 3)"), true);
  assert.equal(isSafeColor("var(--faded)"), true);
  assert.equal(isSafeColor("tomato"), true);
  for (const bad of [
    "red; background:url(https://evil.example/x)",
    "url(https://evil.example/x)",
    "expression(alert(1))",
    "</style><script>alert(1)</script>",
    "#fff; color:red",
  ]) {
    assert.equal(isSafeColor(bad), false, `应拒绝：${JSON.stringify(bad)}`);
    assert.equal(safeColor(bad), "#1677ff");
  }
});

test("频道 slug 只允许小写字母数字连字符", () => {
  assert.equal(isSafeSlug("yaya"), true);
  assert.equal(isSafeSlug("jd-2026"), true);
  assert.equal(isSafeSlug("</loc><script>"), false);
  assert.equal(isSafeSlug("../etc"), false);
  assert.equal(isSafeSlug("a".repeat(65)), false);
});

test("CSP 策略：脚本无 unsafe-inline/eval，style 细分，Trusted Types 显式开启", () => {
  const policy = buildCsp("abc123");
  const enforced = buildCsp("abc123", { trustedTypes: true });
  const directives = policy.split(";").map((d) => d.trim());
  const find = (prefix: string) => directives.find((d) => d.startsWith(prefix)) ?? "";
  const scriptSrc = find("script-src ");
  const styleSrc = find("style-src ");
  const imgSrc = find("img-src ");

  assert.match(scriptSrc, /'nonce-abc123'/);
  assert.match(scriptSrc, /'strict-dynamic'/);
  assert.ok(!scriptSrc.includes("unsafe-inline"));
  assert.ok(!scriptSrc.includes("unsafe-eval"));
  // style 细分：元素级不再放通内联 <style>，属性级保留（React style 必需）
  assert.ok(!styleSrc.includes("unsafe-inline"));
  assert.equal(find("style-src-elem "), "style-src-elem 'self'");
  assert.equal(find("style-src-attr "), "style-src-attr 'unsafe-inline'");
  // 外链图片统一走 /api/img 同源代理后，img-src 不再放通任意 HTTPS 主机
  assert.ok(!imgSrc.includes("https:"));
  assert.ok(!imgSrc.includes("https://*."));
  // 默认不强制（与 Next 16 RSC 的兼容性未验证），显式开启才下发
  assert.ok(!policy.includes("require-trusted-types-for"));
  assert.match(enforced, /require-trusted-types-for 'script'/);
  assert.match(enforced, /trusted-types default/);
  assert.match(policy, /report-uri \/api\/csp-report/);
  assert.match(policy, /report-to csp-endpoint/);
  assert.match(policy, /object-src 'none'/);
  assert.notEqual(buildCsp("one"), buildCsp("two"));
});

test("CSP 灰度开关：TT 可关，旧浏览器可用 style 兼容回退", () => {
  const noTt = buildCsp("x", { trustedTypes: false });
  assert.ok(!noTt.includes("require-trusted-types-for"));

  const compat = buildCsp("x", { styleCompat: true });
  const styleSrc =
    compat
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("style-src ")) ?? "";
  assert.match(styleSrc, /'unsafe-inline'/);
  // 兼容回退只放宽 style-src，不影响元素级细分
  assert.ok(compat.includes("style-src-elem 'self'"));
});

test("CSP 开关：生产强制，开发态一律关闭，非开发态可兜底", () => {
  assert.equal(cspEnabled({ NODE_ENV: "production" }), true);
  assert.equal(cspEnabled({ NODE_ENV: "development" }), false);
  assert.equal(cspEnabled({ NODE_ENV: "development", CSP_ENFORCE: "1" }), false);
  assert.equal(cspEnabled({ CSP_ENFORCE: "1" }), true);
  assert.equal(cspEnabled({}), false);
});
