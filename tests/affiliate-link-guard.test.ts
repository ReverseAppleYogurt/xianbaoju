/**
 * 联盟出站链路永久绿灯护栏（aff-guard-c3）。
 *
 * 两层防护：
 * A. 可执行语句源码契约（先 stripComments，杜绝注释假绿 / 裸标识符弱锚）；
 * B. 路由级行为断言：module.register() + data:text/javascript ESM loader 桩，
 *    零真实网络、零写库，真实加载三条 GET 路由并复用真实 allowlist / redirect-hosts /
 *    stat-collect / ratelimit / link-token；
 * C. 自登记元断言：本文件必须挂在 package.json 的 scripts.test 末尾。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realUrl = (rel: string) => pathToFileURL(path.join(ROOT, rel)).href;

/** 字符串感知地剔除 JS/TS 注释（与 scripts/check-test-coverage.mjs 同口径），保留换行。 */
function stripComments(src: string): string {
  let out = "";
  let state: null | "'" | '"' | "`" | "//" | "/*" = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (state === "'" || state === '"' || state === "`") {
      if (c === "\\") {
        out += c + (n ?? "");
        i += 1;
        continue;
      }
      if (c === state) state = null;
      out += c;
      continue;
    }
    if (state === "//") {
      if (c === "\n") {
        state = null;
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "/*") {
      if (c === "*" && n === "/") {
        state = null;
        out += "  ";
        i += 1;
      } else if (c === "\n") {
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    if (c === "/" && n === "/") {
      state = "//";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "/*";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") state = c;
    out += c;
  }
  return out;
}

const readCode = (rel: string) => stripComments(readFileSync(path.join(ROOT, rel), "utf8"));

// ── B 层：ESM loader 桩状态（每条用例前重置，零写库 / 零联网） ─────────────────
type LinkRow = { id: number; post_id: number; target_url: string; channel_slug?: string };
type PromoRow = { id: number; raw: string; target: string; channel_slug: string };
type GuardState = {
  sourceHosts: string[];
  link: LinkRow | null;
  getLinkCalls: number;
  promo: PromoRow | null;
  clicks: Array<{ id: number; post_id: number; path: string }>;
  materialClicks: Array<{ category: string | null }>;
  extraHostsSeen: string[] | null;
  jumpExtraHostsSeen: string[] | null;
};
type GlobalWithGuard = typeof globalThis & {
  __affGuard?: GuardState;
  __zhxbRl?: Map<string, { hits: number[]; windowMs: number }>;
};
const g = globalThis as GlobalWithGuard;
const savedRateLimitStore = g.__zhxbRl;

function freshState(): GuardState {
  const next: GuardState = {
    sourceHosts: [],
    link: null,
    getLinkCalls: 0,
    promo: null,
    clicks: [],
    materialClicks: [],
    extraHostsSeen: null,
    jumpExtraHostsSeen: null,
  };
  g.__affGuard = next;
  return next;
}

const REAL_LIBS = new Set([
  "allowlist",
  "redirect-hosts",
  "stat-collect",
  "ratelimit",
  "redirect",
  "link-token",
]);
const ALLOWLIST_URL = realUrl("src/lib/allowlist.ts");
const STUBS: Record<string, string> = {
  // 记录调用方传入的动态源白名单，再委托真实 allowlist 做结构 + 域名判定
  allowlist: `
    import { allowedExternalUrl as realExternal, isAllowedUrl as realAllowed } from ${JSON.stringify(ALLOWLIST_URL)};
    export const allowedExternalUrl = (raw, extraHosts = []) => {
      globalThis.__affGuard.extraHostsSeen = extraHosts;
      return realExternal(raw, extraHosts);
    };
    export const isAllowedUrl = (raw, extraHosts = []) => realAllowed(raw, extraHosts);
  `,
  queries: `
    export const getSourceHosts = async () => globalThis.__affGuard.sourceHosts;
    export const getLink = async (id) => {
      globalThis.__affGuard.getLinkCalls += 1;
      const link = globalThis.__affGuard.link;
      return link && link.id === id ? link : null;
    };
    export const trackClick = async (id, postId, meta) => {
      globalThis.__affGuard.clicks.push({ id, post_id: postId, path: meta?.path ?? "" });
    };
  `,
  req: `export const clientIp = async () => "203.0.113.7";`,
  "client-ip": `export const clientIpFromHeaders = () => "203.0.113.7";`,
  "jump-link": `
    import { allowedExternalUrl } from ${JSON.stringify(ALLOWLIST_URL)};
    const norm = (u) => {
      try {
        const x = new URL(u);
        for (const k of [...x.searchParams.keys()]) {
          if (/^utm_/i.test(k) || k === "spm" || k === "from") x.searchParams.delete(k);
        }
        x.hash = "";
        return x.href;
      } catch { return u; }
    };
    export const resolveJumpTarget = async (rawUrl, postId, extraHosts = []) => {
      globalThis.__affGuard.jumpExtraHostsSeen = extraHosts;
      const original = allowedExternalUrl(rawUrl, extraHosts);
      if (!original) return null;
      const promo = globalThis.__affGuard.promo;
      if (!promo || !postId || norm(promo.raw) !== norm(rawUrl)) return original;
      return allowedExternalUrl(promo.target, extraHosts) ?? original;
    };
    export const findWinningJumpLink = async (rawUrl, postId, finalTarget, extraHosts = []) => {
      const promo = globalThis.__affGuard.promo;
      if (!promo || !postId) return null;
      const promoTarget = allowedExternalUrl(promo.target, extraHosts);
      if (!promoTarget || promoTarget.href !== finalTarget.href) return null;
      return { id: promo.id, channel_slug: promo.channel_slug };
    };
  `,
  "material-click.server": `
    export const trackMaterialClickFromRequest = async (payload) => {
      globalThis.__affGuard.materialClicks.push({ category: payload?.category ?? null });
    };
  `,
};

const allLibs = [...new Set([...Object.keys(STUBS), ...REAL_LIBS])];
const urlToLib = Object.fromEntries(allLibs.map((n) => [realUrl(`src/lib/${n}.ts`), n]));
const realUrls = Object.fromEntries([...REAL_LIBS].map((n) => [n, realUrl(`src/lib/${n}.ts`)]));
// --experimental-strip-types 会按 tsconfig paths 把 "@/lib/*" 预解析为真实文件 URL，
// 因此别名与真实 URL 两种形态都要映射（与 tests/behavior-hardening.test.ts 同口径）。
const loaderSource = `
  const byUrl = ${JSON.stringify(urlToLib)};
  const realUrls = ${JSON.stringify(realUrls)};
  const stubs = ${JSON.stringify(STUBS)};
  export async function resolve(specifier, context, nextResolve) {
    // 桩模块内部直连真实 allowlist 文件，不能再被映射回桩，否则递归爆栈
    if (context.parentURL && context.parentURL.startsWith("data:text/javascript,")) {
      return nextResolve(specifier, context);
    }
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    const lib = specifier.startsWith("@/lib/")
      ? specifier.slice(6)
      : Object.prototype.hasOwnProperty.call(byUrl, specifier)
        ? byUrl[specifier]
        : null;
    if (lib !== null && Object.prototype.hasOwnProperty.call(stubs, lib)) {
      return {
        url: "data:text/javascript," + encodeURIComponent(stubs[lib]),
        format: "module",
        shortCircuit: true,
      };
    }
    if (lib !== null && Object.prototype.hasOwnProperty.call(realUrls, lib)) {
      return nextResolve(realUrls[lib], context);
    }
    return nextResolve(specifier, context);
  }
`;
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

const loadRoute = (rel: string) =>
  import(realUrl(rel)) as Promise<{
    GET: (req: unknown, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>;
  }>;

after(() => {
  if (savedRateLimitStore === undefined) delete g.__zhxbRl;
  else g.__zhxbRl = savedRateLimitStore;
  delete g.__affGuard;
});

beforeEach(() => {
  freshState();
  delete g.__zhxbRl;
});

/** 预填限流桶，使 retryAfter 明显不等于硬编码 60（验证 Retry-After 取动态值）。 */
async function primeRateLimit(key: string, limit: number): Promise<void> {
  const rl = await import(realUrl("src/lib/ratelimit.ts"));
  g.__zhxbRl = new Map([[key, { hits: [Date.now() - 30_000], windowMs: 60_000 }]]);
  for (let i = 1; i < limit; i += 1) {
    const r = rl.rateLimit(key, limit, 60_000);
    assert.equal(r.ok, true);
  }
  const blocked = rl.rateLimit(key, limit, 60_000);
  assert.equal(blocked.ok, false);
}

// ── A 层：源码可执行语句契约 ──────────────────────────────────────────────────

test("A1 /go 路由：POST_ID_RE 前置、动态源共享闸门、302/403/429、trackClick 且无上游拦截", () => {
  const code = readCode("src/app/go/[id]/route.ts");
  const idCheckAt = code.indexOf("POST_ID_RE.test(id)");
  const numberAt = code.indexOf("const linkId = Number(id)");
  assert.ok(idCheckAt >= 0, "id 必须先过 POST_ID_RE");
  assert.ok(numberAt > idCheckAt, "POST_ID_RE 必须在 Number(id) 之前");
  assert.match(code, /safeRedirectHosts\(await getSourceHosts\(\)\)/);
  assert.match(code, /allowedExternalUrl\(link\.target_url, extraHosts\)/);
  assert.match(code, /status:\s*403/);
  assert.match(code, /await trackClick\(link\.id, link\.post_id/);
  assert.match(code, /NextResponse\.redirect\(target\.href, 302\)/);
  assert.match(code, /"Retry-After":\s*String\(limited\.retryAfter\)/);
  assert.doesNotMatch(code, /shouldBlockUpstreamJump|upstream_affiliate_blocked/);
  assert.doesNotMatch(code, /function isSafeRedirectHost/);
});

test("A2 /jump 路由：共享闸门、resolveJumpTarget、归因头与动态 Retry-After", () => {
  const code = readCode("src/app/jump/route.ts");
  assert.match(code, /POST_ID_RE\.test\(rawPost\)/);
  assert.match(code, /safeRedirectHosts\(await getSourceHosts\(\)\)/);
  assert.match(code, /resolveJumpTarget\(u, postId, extraHosts\)/);
  assert.match(code, /findWinningJumpLink\(u, postId, target, extraHosts\)/);
  assert.match(code, /NextResponse\.redirect\(target\.href, 302\)/);
  assert.match(code, /\.headers\.set\("X-Robots-Tag", "noindex, nofollow"\)/);
  assert.match(code, /\.headers\.set\("X-Jump-Post", String\(postId\)\)/);
  assert.match(code, /"Retry-After":\s*String\(limited\.retryAfter\)/);
  assert.doesNotMatch(code, /function isSafeRedirectHost/);
});

test("A3 /link 路由：静态白名单 + 相对 Location + 归因统计 + 动态 Retry-After", () => {
  const code = readCode("src/app/link/[token]/route.ts");
  assert.match(code, /allowedExternalUrl\(decoded\.targetUrl, \[\]\)/);
  assert.match(code, /headers:\s*\{\s*Location: "\/"/);
  assert.match(code, /void trackMaterialClickFromRequest\(/);
  assert.match(code, /"Retry-After":\s*String\(limited\.retryAfter\)/);
  assert.doesNotMatch(code, /getSourceHosts\(/, "签名链接不得引入 DB 动态源白名单");
});

test("A4 渲染与解析：html.ts 静态白名单 + /jump?u=，jump-link.ts 归一化与推广目标二次闸门", () => {
  const html = readCode("src/lib/html.ts");
  assert.match(html, /isAllowedUrl\(url, \[\]\)/);
  assert.match(html, /const jump = shouldJumpViaPost\(url, postId, opts\)/);
  assert.ok(
    html.includes("/jump?u=${encodeURIComponent(url)}${attribution}"),
    "正文链接必须生成 /jump?u= 中转地址"
  );
  assert.match(html, /POST_JUMP_JD_HOSTS\.includes\(host\)/);
  assert.match(html, /"shop\.sc\.weibo\.com"/);

  const jumpLink = readCode("src/lib/jump-link.ts");
  assert.match(jumpLink, /const key = stripTrackingParams\(rawUrl\)/);
  assert.match(jumpLink, /stripTrackingParams\(row\.raw_url\) !== key/);
  assert.match(jumpLink, /allowedExternalUrl\(monetized, extraHosts\) \?\? original/);
});

test("A5 共享动态源闸门与写入侧四处口径一致", () => {
  const shared = readCode("src/lib/redirect-hosts.ts");
  assert.match(shared, /export function isSafeRedirectHost\(host: string\): boolean/);
  assert.match(
    shared,
    /export function safeRedirectHosts\(hosts: readonly string\[\]\): string\[\]/
  );
  assert.match(shared, /net\.isIP\(h\) !== 0/);
  assert.match(shared, /SELF_HOSTS\.has\(h\)/);
  assert.match(shared, /assertPublicUrl\(`https:\/\/\$\{h\}`\)/);

  const admin = readCode("src/app/admin/actions.ts");
  assert.match(admin, /isAllowedUrl\(href, safeRedirectHosts\(await getSourceHosts\(\)\)\)/);
  const ingest = readCode("src/lib/ingest.ts");
  assert.match(
    ingest,
    /isAllowedUrl\(item\.url, sourceHost \? safeRedirectHosts\(\[sourceHost\]\) : \[\]\)/
  );
});

test("A6 safeRedirectHosts 纯函数行为：排除私网/环回/localhost/非法标签/本站域名", async () => {
  const savedSite = process.env.SITE_URL;
  const savedPublic = process.env.NEXT_PUBLIC_SITE_URL;
  delete process.env.SITE_URL;
  delete process.env.NEXT_PUBLIC_SITE_URL;
  try {
    const mod = await import(realUrl("src/lib/redirect-hosts.ts"));
    const inputs = [
      "promo.example.org",
      "127.0.0.1",
      "10.0.0.5",
      "192.168.1.1",
      "localhost",
      "foo.localhost",
      "xianbaoju.com",
      "www.xianbaoju.com",
      "shop.xianbaoju.com",
      "bad..label",
      "not-a-domain",
      "PROMO.EXAMPLE.ORG",
    ];
    assert.deepEqual(mod.safeRedirectHosts(inputs), ["promo.example.org"]);
    assert.equal(mod.isSafeRedirectHost("127.0.0.1"), false);
    process.env.SITE_URL = "https://staging.xianbaoju.test";
    assert.equal(mod.isSafeRedirectHost("staging.xianbaoju.test"), false);
    assert.equal(mod.isSafeRedirectHost("api.staging.xianbaoju.test"), false);
    assert.equal(mod.isSafeRedirectHost("promo.example.org"), true);
  } finally {
    if (savedSite === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = savedSite;
    if (savedPublic === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = savedPublic;
  }
});

// ── B 层：路由级行为断言 ──────────────────────────────────────────────────────

test("B1 /go：合法行 302 + 过滤动态源 + trackClick 1 次；非法 id 形状零查库", async () => {
  const st = freshState();
  st.sourceHosts = ["promo.example.org", "127.0.0.1", "localhost", "xianbaoju.com", "bad..label"];
  st.link = {
    id: 42,
    post_id: 1001,
    target_url: "https://item.jd.com/123.html",
    channel_slug: "jd",
  };
  const { NextRequest } = await import("next/server.js");
  const { GET } = await loadRoute("src/app/go/[id]/route.ts");

  const res = await GET(new NextRequest("http://127.0.0.1:3000/go/42"), {
    params: Promise.resolve({ id: "42" }),
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "https://item.jd.com/123.html");
  assert.deepEqual(st.extraHostsSeen, ["promo.example.org"]);
  assert.equal(st.clicks.length, 1);
  assert.deepEqual(st.clicks[0], { id: 42, post_id: 1001, path: "/go/42" });

  const badIds = ["0x2a", "1e2", "1.0", "01", "0", "-42", "42abc"];
  for (const id of badIds) {
    const before = st.getLinkCalls;
    const r = await GET(new NextRequest(`http://127.0.0.1:3000/go/${id}`), {
      params: Promise.resolve({ id }),
    });
    assert.equal(r.status, 302, `非法 id ${id} 必须站内回首页`);
    assert.equal(r.headers.get("Location"), "/");
    assert.equal(st.getLinkCalls, before, `非法 id ${id} 不得查库`);
  }
  assert.equal(st.clicks.length, 1, "非法 id 不得污染点击统计");
});

test("B2 /go：userinfo 伪装 403 且零 trackClick；超限流 429 且 Retry-After 为动态值", async () => {
  const st = freshState();
  st.link = { id: 43, post_id: 1001, target_url: "https://evil@jd.com/steal" };
  const { NextRequest } = await import("next/server.js");
  const { GET } = await loadRoute("src/app/go/[id]/route.ts");

  const bad = await GET(new NextRequest("http://127.0.0.1:3000/go/43"), {
    params: Promise.resolve({ id: "43" }),
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get("Location"), null);
  assert.equal(st.clicks.length, 0, "403 不得记点击");

  const st2 = freshState();
  await primeRateLimit("go:203.0.113.7", 120);
  const limited = await GET(new NextRequest("http://127.0.0.1:3000/go/43"), {
    params: Promise.resolve({ id: "43" }),
  });
  assert.equal(limited.status, 429);
  const retry = Number(limited.headers.get("Retry-After"));
  assert.ok(retry >= 25 && retry <= 35, `Retry-After 应取动态值 ~30，实际 ${retry}`);
  assert.equal(st2.clicks.length, 0, "429 不得记点击");
});

test("B3 /jump：推广行胜出 302 + 归因头 + trackClick 1 次；非白名单 403；无推广行原链放行不记点击", async () => {
  const st = freshState();
  st.sourceHosts = ["promo.example.org", "127.0.0.1", "localhost", "xianbaoju.com"];
  st.promo = {
    id: 77,
    raw: "https://u.jd.com/abc12345",
    target: "https://item.jd.com/999.html?utm_source=me",
    channel_slug: "jd",
  };
  const { NextRequest } = await import("next/server.js");
  const { GET } = await loadRoute("src/app/jump/route.ts");

  const res = await GET(
    new NextRequest("http://127.0.0.1:3000/jump?u=https%3A%2F%2Fu.jd.com%2Fabc12345&p=1001")
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), st.promo.target);
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(res.headers.get("X-Jump-Post"), "1001");
  assert.deepEqual(st.jumpExtraHostsSeen, ["promo.example.org"]);
  assert.equal(st.clicks.length, 1);
  assert.deepEqual(st.clicks[0], { id: 77, post_id: 1001, path: "/jump" });

  const st2 = freshState();
  st2.sourceHosts = ["promo.example.org"];
  const passThrough = await GET(
    new NextRequest("http://127.0.0.1:3000/jump?u=https%3A%2F%2Fitem.jd.com%2F777.html&p=1001")
  );
  assert.equal(passThrough.status, 302);
  assert.equal(passThrough.headers.get("Location"), "https://item.jd.com/777.html");
  assert.equal(st2.jumpExtraHostsSeen?.length, 1);
  assert.equal(st2.clicks.length, 0, "无推广行时原链放行不记点击");

  const blocked = await GET(
    new NextRequest("http://127.0.0.1:3000/jump?u=https%3A%2F%2Fevil.example.com%2Fx&p=1001")
  );
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("Location"), null);
  assert.equal(st2.clicks.length, 0, "403 不得记点击");
});

test("B4 /jump：超限流 429 且 Retry-After 为动态值", async () => {
  const st = freshState();
  await primeRateLimit("jump:203.0.113.7", 120);
  const { NextRequest } = await import("next/server.js");
  const { GET } = await loadRoute("src/app/jump/route.ts");
  const limited = await GET(
    new NextRequest("http://127.0.0.1:3000/jump?u=https%3A%2F%2Fitem.jd.com%2F777.html")
  );
  assert.equal(limited.status, 429);
  const retry = Number(limited.headers.get("Retry-After"));
  assert.ok(retry >= 25 && retry <= 35, `Retry-After 应取动态值 ~30，实际 ${retry}`);
  assert.equal(st.clicks.length, 0);
});

test("B5 /link：有效签名 token 302 + noindex + 归因统计 + 静态白名单；篡改/非白名单回首页", async () => {
  const st = freshState();
  st.sourceHosts = ["promo.example.org"];
  const { signAttributedLinkToken } = await import(realUrl("src/lib/link-token.ts"));
  const { NextRequest } = await import("next/server.js");
  const { GET } = await loadRoute("src/app/link/[token]/route.ts");
  const goodUrl = "https://item.jd.com/555.html";
  const token = signAttributedLinkToken(goodUrl);

  const ok = await GET(new NextRequest(`http://127.0.0.1:3000/link/${token}`), {
    params: Promise.resolve({ token }),
  });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("Location"), goodUrl);
  assert.equal(ok.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.deepEqual(st.extraHostsSeen, [], "签名链接不得使用 DB 动态源");
  await new Promise((r) => setImmediate(r));
  assert.equal(st.materialClicks.length, 1);

  const st2 = freshState();
  const dot = token.lastIndexOf(".");
  const tampered = `${token.slice(0, dot + 1)}${token[dot + 1] === "A" ? "B" : "A"}${token.slice(dot + 2)}`;
  const bad = await GET(new NextRequest(`http://127.0.0.1:3000/link/${tampered}`), {
    params: Promise.resolve({ token: tampered }),
  });
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.get("Location"), "/");
  assert.equal(bad.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(st2.materialClicks.length, 0);

  const st3 = freshState();
  const evilToken = signAttributedLinkToken("https://evil.example.com/steal");
  const evil = await GET(new NextRequest(`http://127.0.0.1:3000/link/${evilToken}`), {
    params: Promise.resolve({ token: evilToken }),
  });
  assert.equal(evil.status, 302);
  assert.equal(evil.headers.get("Location"), "/");
  assert.equal(st3.materialClicks.length, 0);
});

// ── C 层：自登记元断言 ────────────────────────────────────────────────────────

test("C1 自登记：scripts.test 末尾挂载本永久护栏", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const entries = String(pkg.scripts.test).trim().split(/\s+/);
  assert.equal(entries[entries.length - 1], "tests/affiliate-link-guard.test.ts");
});
