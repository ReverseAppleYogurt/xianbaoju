import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { buildCsp, cspEnabled } from "../src/lib/csp.ts";
import {
  isSafeColor,
  isSafeExternalHref,
  isSafeSlug,
  safeColor,
  safeExternalHref,
  safeNext,
} from "../src/lib/safe-url.ts";
import { allowedExternalUrl, isAllowedUrl } from "../src/lib/allowlist.ts";
import {
  allowPrivateSourcesForIngest,
  assertPublicUrl,
  assertPublicUrlDeep,
} from "../src/lib/ssrf.ts";
import {
  hostHeaderHostname,
  isAllowedSiteHost,
  resolveSiteOrigin,
} from "../src/lib/site-origin.ts";

// stat.ts 等源码使用无扩展名相对导入；node --experimental-strip-types 直跑需要补 .ts 的钩子
register("./support/loader.mjs", import.meta.url);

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

test("CSP 策略：脚本无 unsafe-inline/eval，style 细分，默认强制 Trusted Types", () => {
  const policy = buildCsp("abc123");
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
  // 默认强制 TT；显式关闭时不下发
  assert.match(policy, /require-trusted-types-for 'script'/);
  assert.match(policy, /trusted-types default/);
  assert.ok(!buildCsp("x", { trustedTypes: false }).includes("require-trusted-types-for"));
  assert.match(policy, /report-uri \/api\/csp-report/);
  assert.match(policy, /report-to csp-endpoint/);
  assert.match(policy, /object-src 'none'/);
  assert.notEqual(buildCsp("one"), buildCsp("two"));
  // 纯 HTTP 部署（未备案只能用 IP）不能下发升级指令，否则静态资源会被升到 443
  assert.ok(!buildCsp("abc123", { secure: false }).includes("upgrade-insecure-requests"));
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

test("CSP 开关：仅 next dev 关闭，NODE_ENV 误配仍强制", () => {
  assert.equal(cspEnabled({ NODE_ENV: "production" }), true);
  assert.equal(cspEnabled({ NODE_ENV: "development" }), false);
  assert.equal(cspEnabled({ NODE_ENV: "development", CSP_ENFORCE: "1" }), false);
  assert.equal(cspEnabled({ CSP_ENFORCE: "1" }), true);
  assert.equal(cspEnabled({}), true);
  assert.equal(cspEnabled({ NODE_ENV: "test" }), true);
});

test("转链白名单拒绝 userinfo / 端口 / IP 字面量 / 编码混淆", () => {
  assert.equal(isAllowedUrl("https://u.jd.com/abc?x=1"), true);
  assert.equal(isAllowedUrl("https://news.ixbk.net/a.html", ["news.ixbk.net"]), true);
  assert.equal(allowedExternalUrl("https://jd.com")?.href, "https://jd.com/");
  assert.equal(isAllowedUrl("https://jd.com./x"), true); // 合法 FQDN 尾点不误杀
  for (const bad of [
    "https://evil.example@jd.com/x",
    "https://jd.com@evil.example/x",
    "https://jd.com:8080/x",
    "http://jd.com:443/x", // 协议与端口错配
    "https://jd.com\\@evil.example/x",
    "https://[0:0:0:0:0:0:0:1]@jd.com/x",
    "https://127.0.0.1/x",
    "https://jd.com/\u0000x",
    "x".repeat(3000),
  ]) {
    assert.equal(isAllowedUrl(bad), false, `应拒绝：${JSON.stringify(bad)}`);
  }
});

test("SSRF：IPv6 展开 / IPv4 嵌入 / NAT64 变体同样按内网拒绝", async () => {
  for (const bad of [
    "http://[0:0:0:0:0:0:0:1]/",
    "http://[0:0:0:0:0:ffff:7f00:1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::127.0.0.1]/", // IPv4-compatible，终审 H1 的绕过写法
    "http://[::ffff:0:127.0.0.1]/", // SIIT
    "http://[64:ff9b::7f00:1]/", // NAT64 映射回 127.0.0.1
    "http://[fd00::1]/",
    "http://[fe80::1]/",
  ]) {
    assert.throws(() => assertPublicUrl(bad), /本机|内网/, `应拒绝：${bad}`);
  }
  assert.doesNotThrow(() => assertPublicUrl("https://[2606:4700::1111]/"));
  assert.doesNotThrow(() => assertPublicUrl("https://[::ffff:8.8.8.8]/")); // 公网映射地址不误杀
  const { assertPublicUrlDeep } = await import("../src/lib/ssrf.ts");
  // opt-in 的逐跳端口闸门：在 DNS 复查之前就拒绝，不需要真实网络
  await assert.rejects(
    () => assertPublicUrlDeep("https://sspai.com:8443/", false, { rejectNonDefaultPort: true }),
    /端口/
  );
});

test("站内跳转目标拒绝协议相对与百分号编码变体", async () => {
  assert.equal(safeNext("/p/123?a=1"), "/p/123?a=1");
  assert.equal(safeNext("/p/1?tag=100%"), "/p/1?tag=100%"); // 孤立 % 不该丢目标
  const { withNext } = await import("../src/lib/safe-url.ts");
  assert.equal(
    withNext("/login?sent=1&email=a%40b.com", "/p/1?x=1"),
    "/login?sent=1&email=a%40b.com&next=%2Fp%2F1%3Fx%3D1"
  );
  assert.equal(withNext("/login", "//evil.com"), "/login?next=%2F");
  for (const bad of [
    "//evil.com",
    "/\\evil.com",
    "/%2f%2fevil.com",
    "/%5cevil.com",
    "https://evil.com",
    "/p/1\r\nX-Injected: 1",
    "",
  ]) {
    assert.equal(safeNext(bad), "/", `应拒绝：${JSON.stringify(bad)}`);
  }
});

test("SSRF：采集开关只影响显式采集入口，默认出站始终拒绝内网", async () => {
  const saved = process.env.ALLOW_PRIVATE_SOURCES;
  process.env.ALLOW_PRIVATE_SOURCES = "1";
  try {
    assert.equal(allowPrivateSourcesForIngest(), true);
    await assert.rejects(assertPublicUrlDeep("http://127.0.0.1/x"), /内网/);
    assert.doesNotThrow(() =>
      assertPublicUrl("http://127.0.0.1/x", allowPrivateSourcesForIngest())
    );
  } finally {
    if (saved === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = saved;
  }
});

test("邮件链接与新机初始化：只信被覆盖的 Host，setup 先装 upstream 并用 webroot 签证书", () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  const subscribe = read("src/app/(site)/subscribe/actions.ts");
  const nginx = read("deploy/nginx.conf");
  const setup = read("deploy/setup-server.sh");

  assert.doesNotMatch(subscribe, /h\.get\(\s*["']x-forwarded-host["']\s*\)/i);
  assert.equal(
    (nginx.match(/proxy_set_header X-Forwarded-Host \$host;/g) ?? []).length,
    2,
    "两个反代 server 块都必须覆盖客户端伪造的 X-Forwarded-Host"
  );
  assert.match(setup, /install -m 644 "\$APP_DIR\/deploy\/xianbaoju-upstream\.conf"/);
  assert.match(setup, /certbot certonly --webroot/);
  assert.doesNotMatch(setup, /^\s*(?:if\s+)?certbot --nginx/m);
  assert.ok(
    setup.includes("/etc/letsencrypt/live/$DOMAIN/fullchain.pem"),
    "已有证书时必须直接装完整 HTTPS 模板，避免重跑把线上降级为 HTTP"
  );
  assert.ok(
    setup.includes("/etc/letsencrypt/renewal-hooks/deploy/xianbaoju-reload"),
    "webroot 模式必须安装续期 reload hook"
  );
});

test("转链拒绝路径的 302 Location 必须是站内相对 /，不得回显伪造 Host", async () => {
  // 真实 route 用 @/ 别名与 Next 的扩展名省略写法；node --test 默认不解析。
  // 注册最小 loader：只把 next/server 指向 next/server.js，并把 route 的四个依赖换成
  // 触发拒绝路径的最小桩，从而让断言落在真实 GET -> redirectHome 的响应头上。
  const loaderSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'next/server') return nextResolve('next/server.js', context);
      if (specifier.startsWith('@/lib/')) {
        const name = specifier.slice(6);
        const stubs = {
          allowlist: 'export const allowedExternalUrl = () => null;',
          'link-token': 'export const verifyAttributedLinkToken = () => null;',
          'material-click.server': 'export const trackMaterialClickFromRequest = async () => {};',
          ratelimit: 'export const rateLimit = () => ({ ok: true });',
          req: 'export const clientIp = async () => "127.0.0.1";',
        };
        const source = stubs[name] ?? 'export {};';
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

  const routeUrl = pathToFileURL(path.join(process.cwd(), "src/app/link/[token]/route.ts")).href;
  const { GET } = (await import(routeUrl)) as {
    GET: (req: unknown, ctx: { params: Promise<{ token: string }> }) => Promise<Response>;
  };

  // 伪造 Host / 内部地址：若实现回退到 new URL("/", req.url)，Location 会带 host。
  const req = { url: "http://0.0.0.0:3000/link/xxx", headers: new Headers() };
  const res = await GET(req, { params: Promise.resolve({ token: "definitely-invalid" }) });

  assert.equal(res.status, 302, "拒绝路径必须仍是 302");
  const location = res.headers.get("Location");
  assert.equal(location, "/", "Location 必须是站内相对 /，不得带任何 host");
  if (location !== null) {
    assert.ok(!location.includes("://"), `Location 不得含协议：${location}`);
    assert.ok(!location.startsWith("//"), `Location 不得是协议相对地址：${location}`);
    assert.ok(!location.includes("0.0.0.0"), `Location 不得回显请求 Host：${location}`);
  }
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow", "noindex 头不能丢");
});

test("邮件链接站点根：只信白名单 Host，保留请求协议，伪造 Host 回退配置", () => {
  const base = {
    siteUrl: "https://xianbaoju.com",
    publicSiteUrl: "https://www.xianbaoju.com",
    nodeEnv: "production",
  };

  // 合法域名保留按 x-forwarded-proto 选协议的行为；默认（无/非 https）必须回 http（线上只有 80）
  assert.equal(resolveSiteOrigin({ ...base, host: "xianbaoju.com" }), "http://xianbaoju.com");
  assert.equal(
    resolveSiteOrigin({ ...base, host: "www.xianbaoju.com", forwardedProto: "http" }),
    "http://www.xianbaoju.com"
  );
  assert.equal(
    resolveSiteOrigin({ ...base, host: "xianbaoju.com", forwardedProto: "https" }),
    "https://xianbaoju.com"
  );
  // 可带端口，比对用 hostname 小写
  assert.equal(
    resolveSiteOrigin({ ...base, host: "XIANBAOJU.COM:8080" }),
    "http://XIANBAOJU.COM:8080"
  );
  // 配置站点 URL 的 hostname 同样放行
  assert.equal(
    resolveSiteOrigin({
      host: "staging.example.com",
      siteUrl: "https://Staging.Example.com/",
      publicSiteUrl: "",
      nodeEnv: "production",
    }),
    "http://staging.example.com"
  );

  // 伪造 Host：字符集不合法或不在白名单，一律回退配置地址
  for (const bad of [
    "evil.example",
    "xianbaoju.com.evil.example",
    "evil-xianbaoju.com",
    "evil.example:80",
    "xianbaoju.com@evil.example",
    "evil.example/xianbaoju.com",
    "localhost:3000",
    "127.0.0.1:3000",
  ]) {
    assert.equal(
      resolveSiteOrigin({ ...base, host: bad, forwardedProto: "https", nodeEnv: "production" }),
      "https://xianbaoju.com",
      `伪造 Host 必须回退配置：${bad}`
    );
  }
  // 原型链键名也不能混过 Host 校验
  for (const bad of ["constructor", "toString", "__proto__"]) {
    assert.equal(isAllowedSiteHost(bad, base), false, `原型链键不得放行：${bad}`);
  }
  assert.equal(hostHeaderHostname("xianbaoju.com:443"), "xianbaoju.com");
  assert.equal(hostHeaderHostname("bad host"), null);

  // 回退顺序：SITE_URL || NEXT_PUBLIC_SITE_URL || http://localhost:3000，去尾斜杠
  assert.equal(
    resolveSiteOrigin({
      host: "evil.example",
      siteUrl: "http://a.example/",
      publicSiteUrl: "https://b.example",
    }),
    "http://a.example"
  );
  assert.equal(
    resolveSiteOrigin({ host: "evil.example", siteUrl: "", publicSiteUrl: "https://b.example///" }),
    "https://b.example"
  );
  assert.equal(resolveSiteOrigin({ host: "evil.example" }), "http://localhost:3000");

  // 开发环境放行本机 Host；生产 / 未显式声明 development 一律拒绝
  for (const host of ["localhost", "localhost:3000", "127.0.0.1", "127.0.0.1:3000", "::1"]) {
    assert.equal(
      resolveSiteOrigin({ host, nodeEnv: "development" }),
      `http://${host}`,
      `开发环境应放行本机 Host：${host}`
    );
    assert.equal(
      resolveSiteOrigin({
        host,
        nodeEnv: "production",
        publicSiteUrl: "https://xianbaoju.com",
      }),
      "https://xianbaoju.com",
      `生产环境不得放行本机 Host：${host}`
    );
    assert.equal(
      resolveSiteOrigin({ host, publicSiteUrl: "https://xianbaoju.com" }),
      "https://xianbaoju.com",
      `未声明 development 时按生产处理：${host}`
    );
  }

  // actions.ts 必须委托给纯函数模块，不能自己信任任意 Host
  const subscribe = fs.readFileSync(
    path.join(process.cwd(), "src/app/(site)/subscribe/actions.ts"),
    "utf8"
  );
  assert.match(subscribe, /import\s+\{\s*resolveSiteOrigin\s*\}\s+from\s+"@\/lib\/site-origin"/);
  assert.doesNotMatch(subscribe, /return\s+`\$\{proto\}:\/\/\$\{host\}`/);
});

test("部署脚本供应链加固：docker-compose pin 版本并校验 SHA256，禁止 releases/latest", () => {
  const setup = fs.readFileSync(path.join(process.cwd(), "deploy/setup-server.sh"), "utf8");
  assert.match(setup, /COMPOSE_VERSION="v2\.40\.3"/, "必须 pin 官方 release 版本");
  assert.match(setup, /sha256sum -c/, "下载后必须校验 SHA256");
  assert.doesNotMatch(
    setup,
    /releases\/latest\/download/,
    "不得使用无审计基线的 releases/latest 下载"
  );
  const x86 = "dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372";
  const arm = "d26373b19e89160546d15407516cc59f453030d9bc5b43ba7faf16f7b4980137";
  assert.ok(setup.includes(x86) && setup.includes(arm), "两个架构的预期 SHA256 都必须硬编码");
});

test("反馈去重键只按 IP 前缀派生：换 UA 不会得到新 key，跨网段才变化", async () => {
  const { makeFeedbackReporterKey } = await import("../src/lib/stat.ts");
  const base = makeFeedbackReporterKey({ ip: "43.143.21.3" });
  assert.match(base, /^[0-9a-f]{32}$/, "只落 HMAC 摘要，不落原始 IP/UA");

  // 同一 IP 重复调用稳定；/24 内不同 IP 归一到同一前缀
  assert.equal(makeFeedbackReporterKey({ ip: "43.143.21.3" }), base);
  assert.equal(
    makeFeedbackReporterKey({ ip: "43.143.21.99" }),
    base,
    "同一 /24 前缀应视为同一反馈者"
  );
  // 旧调用方即使仍夹带 ua 字段也不能影响结果：UA 是可随意更换的客户端输入
  const withUaA = makeFeedbackReporterKey({ ip: "43.143.21.3", ua: "UA-A" } as unknown as {
    ip: string;
  });
  const withUaB = makeFeedbackReporterKey({ ip: "43.143.21.3", ua: "UA-B" } as unknown as {
    ip: string;
  });
  assert.equal(withUaA, base, "同 IP 换 UA 不得产生不同 key");
  assert.equal(withUaB, base, "同 IP 换 UA 不得产生不同 key");

  // 不同网段即不同反馈者
  const otherSubnet = makeFeedbackReporterKey({ ip: "43.143.22.3" });
  assert.notEqual(otherSubnet, base);
  // IPv6 按 /48 归并：地址轮换不产生新 key
  assert.equal(
    makeFeedbackReporterKey({ ip: "2001:db8:1234::1" }),
    makeFeedbackReporterKey({ ip: "2001:db8:1234:ffff::2" })
  );
  assert.notEqual(
    makeFeedbackReporterKey({ ip: "2001:db8:1234::1" }),
    makeFeedbackReporterKey({ ip: "2001:db8:abcd::1" })
  );

  // 实现侧确认不再读取 UA；调用点同步为新签名
  const statSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/stat.ts"), "utf8");
  const fnStart = statSrc.indexOf("export function makeFeedbackReporterKey");
  assert.ok(fnStart >= 0);
  const fnBlock = statSrc.slice(fnStart, statSrc.indexOf("\n}", fnStart) + 2);
  assert.match(fnBlock, /ipPrefix\(input\.ip\)/);
  assert.doesNotMatch(fnBlock, /input\.ua/);
  const feedbackAction = fs.readFileSync(
    path.join(process.cwd(), "src/app/(site)/feedback/actions.ts"),
    "utf8"
  );
  assert.match(feedbackAction, /makeFeedbackReporterKey\(\{\s*ip\s*\}\)/);
  assert.doesNotMatch(feedbackAction, /makeFeedbackReporterKey\(\{\s*ip,\s*ua\s*\}\)/);
});
