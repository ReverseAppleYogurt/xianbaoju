import test from "node:test";
import assert from "node:assert/strict";
import { buildCsp, cspDisabledReason, cspEnabled } from "../src/lib/csp.ts";
import { escapeXml } from "../src/lib/html.ts";
import { imgProxyUrl, signImageUrl, verifyImageSig } from "../src/lib/img-proxy.ts";
import { isSafeColor, safeColor, safeExternalHref } from "../src/lib/safe-url.ts";

// 自给密钥：自托管 runner 可能预设 NODE_ENV=production，不能依赖外部环境
process.env.IMG_PROXY_SECRET ??= "test-img-secret";

test("CSP 未启用时有可断言原因，Trusted Types 默认强制、可显式关闭", () => {
  assert.equal(cspDisabledReason({ NODE_ENV: "production" }), null);
  assert.equal(cspDisabledReason({ NODE_ENV: "development" }), "dev-hmr");
  assert.equal(cspDisabledReason({}), null); // NODE_ENV 误配不再静默关闭 CSP
  assert.equal(cspEnabled({}), true);
  assert.equal(cspEnabled({ CSP_ENFORCE: "1" }), true);
  // a2c9afe 起默认强制 TT：此前这条断言与 security.test.ts 的「默认强制」互相矛盾，
  // 导致 npm test 恒 1 红、verify --full 恒 FAIL。统一到当前实现口径（人类已批准改断言）。
  assert.match(buildCsp("abc"), /require-trusted-types-for 'script'/);
  assert.ok(!buildCsp("abc", { trustedTypes: false }).includes("require-trusted-types-for"));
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

test("413 早退分支同样下发 CSP，且请求体判定接入 proxy", async () => {
  const fs = await import("node:fs");
  const nodePath = await import("node:path");
  const src = fs.readFileSync(nodePath.join(process.cwd(), "src", "proxy.ts"), "utf8");
  assert.match(src, /applyCspHeaders\(new NextResponse\("payload too large"/);
  assert.match(src, /isOversizedRequest\(\{/);
});

test("请求体上限是运行时判定：CL 超限与 /api chunked 被拒，正常表单不误伤", async () => {
  const { isOversizedRequest, MAX_BODY_BYTES } = await import("../src/lib/body-guard.ts");
  const base = { pathname: "/api/read", contentLength: null, transferEncoding: null };
  assert.equal(
    isOversizedRequest({ ...base, method: "GET", contentLength: String(MAX_BODY_BYTES + 1) }),
    false
  );
  assert.equal(
    isOversizedRequest({ ...base, method: "POST", contentLength: String(MAX_BODY_BYTES + 1) }),
    true
  );
  assert.equal(isOversizedRequest({ ...base, method: "POST", transferEncoding: "chunked" }), true);
  assert.equal(
    isOversizedRequest({
      ...base,
      pathname: "/admin/posts",
      method: "POST",
      transferEncoding: "chunked",
    }),
    false
  );
  assert.equal(isOversizedRequest({ ...base, method: "POST", contentLength: "100" }), false);
});

test("采集响应体 2MB 上限在流式与无流回退两条路径都生效", async () => {
  const { readTextLimited } = await import("../src/lib/read-text.ts");
  const big = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
        controller.close();
      },
    })
  );
  await assert.rejects(() => readTextLimited(big), /2MB/);
  assert.equal(await readTextLimited(new Response("ok")), "ok");
  assert.equal(await readTextLimited(new Response(null)), "");
  const noBody = {
    body: null,
    text: async () => "x".repeat(2 * 1024 * 1024 + 1),
  } as unknown as Response;
  await assert.rejects(() => readTextLimited(noBody), /2MB/);
});

test("排行/足迹四处频道内联色统一走 safeColor()，非法色值安全回退", async () => {
  const fs = await import("node:fs");
  const nodePath = await import("node:path");
  const files = [
    "src/components/ranking.tsx",
    "src/app/(site)/rank/[window]/page.tsx",
    "src/app/(site)/deal-rank/page.tsx",
    "src/app/(site)/footprints/page.tsx",
  ];
  for (const rel of files) {
    const src = fs.readFileSync(nodePath.join(process.cwd(), rel), "utf8");
    assert.match(src, /import \{ safeColor \} from "@\/lib\/safe-url";/);
    assert.match(src, /color: safeColor\((?:row|p)\.channel_color\)/);
    assert.ok(
      !/color:\s*(?:row|p)\.channel_color\b/.test(src),
      `${rel} 仍存在裸 channel_color 内联样式`
    );
  }
  assert.equal(safeColor("#1677ff"), "#1677ff");
  assert.equal(safeColor("rgb(30 41 59 / 0.9)"), "rgb(30 41 59 / 0.9)");
  for (const bad of [
    "#1677ff; background:url(https://evil/x)",
    "red}</style><script>",
    "#1677ff/*",
  ]) {
    assert.equal(safeColor(bad), "#1677ff", `应安全回退：${bad}`);
  }
});

test("9 处 DB 频道内联色统一走 safeColor()，不留裸颜色表达式", async () => {
  const fs = await import("node:fs");
  const nodePath = await import("node:path");
  const read = (rel: string) => fs.readFileSync(nodePath.join(process.cwd(), rel), "utf8");

  const importFiles = [
    "src/app/(site)/favorites/page.tsx",
    "src/app/(site)/low-price/page.tsx",
    "src/app/admin/(protected)/sources/page.tsx",
    "src/app/admin/(protected)/page.tsx",
    "src/app/admin/(protected)/auto-review/page.tsx",
    "src/app/admin/(protected)/channels/page.tsx",
    "src/components/sidebar.tsx",
    "src/app/(site)/nav/page.tsx",
    "tests/security-hardening.test.ts",
  ];
  for (const rel of importFiles) {
    assert.match(
      read(rel),
      /import \{[^}]*\bsafeColor\b[^}]*\} from ["'][^"']*safe-url(?:\.ts)?["'];/,
      `${rel} 缺少 safeColor import`
    );
  }

  const cases = [
    {
      rel: "src/app/(site)/favorites/page.tsx",
      bare: /color:\s*p\.channel_color\b/,
      wrapped: /color: safeColor\(p\.channel_color\)/,
    },
    {
      rel: "src/app/(site)/low-price/page.tsx",
      bare: /color:\s*row\.channel_color\b/,
      wrapped: /color: safeColor\(row\.channel_color\)/,
    },
    {
      rel: "src/app/admin/(protected)/sources/page.tsx",
      bare: /color:\s*s\.channel_color\b/,
      wrapped: /color: safeColor\(s\.channel_color(?:\s*\?\?\s*"")?\)/,
    },
    {
      rel: "src/app/admin/(protected)/page.tsx",
      bare: /color:\s*p\.channel_color\b/,
      wrapped: /color: safeColor\(p\.channel_color\)/,
      expected: 2,
    },
    {
      rel: "src/app/admin/(protected)/auto-review/page.tsx",
      bare: /color:\s*p\.channel_color\b/,
      wrapped: /color: safeColor\(p\.channel_color\)/,
    },
    {
      rel: "src/app/admin/(protected)/channels/page.tsx",
      bare: /color:\s*c\.color\b/,
      wrapped: /color: safeColor\(c\.color\)/,
    },
    {
      rel: "src/components/sidebar.tsx",
      bare: /background:\s*c\.color\b/,
      wrapped: /background: safeColor\(c\.color\)/,
    },
    {
      rel: "src/app/(site)/nav/page.tsx",
      bare: /background:\s*c\.color\b/,
      wrapped: /background: safeColor\(c\.color\)/,
    },
  ];
  let wrappedTotal = 0;
  for (const item of cases) {
    const src = read(item.rel);
    assert.ok(!item.bare.test(src), `${item.rel} 仍存在裸频道色内联样式`);
    const hits = src.match(new RegExp(item.wrapped.source, "g")) ?? [];
    assert.ok(hits.length > 0, `${item.rel} 缺少 safeColor(...) 包裹调用`);
    wrappedTotal += hits.length;
  }
  assert.equal(wrappedTotal, 9, "应覆盖全部 9 处 DB 频道内联色");
});
