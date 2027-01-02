import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { convertAffiliateLinks } from "../src/lib/affiliate.ts";
import { extractJdMaterialId } from "../src/lib/jd-union.ts";
import type { JdUnionConfig, Transport } from "../src/lib/jd-union.ts";
import { renderContent } from "../src/lib/html.ts";
import {
  DESKTOP_UA,
  SPIDER_UA,
  cleanJdLanding,
  classifyJdLanding,
  isWeiboShopUrl,
  resolveWeiboShopLink,
} from "../src/lib/weibo-shop.ts";
import type { WeiboShopFetchNoRedirect, WeiboShopFetchText } from "../src/lib/weibo-shop.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/* ---------------- 公共夹具 ---------------- */

const SHOP_URL = "https://shop.sc.weibo.com/h5/goods/index?iid=10162324507361";
const JDC_URL = "https://union-click.jd.com/jdc?e=&p=JDCPLACE";
const JDA_URL = "https://union-click.jd.com/jda?e=&p=JDAPPLACE&refer=norefer";
const ITEM_LANDING =
  "https://item.jd.com/10162324507361.html?daogou_uid=abc&pcdk=xyz&cu=true&utm_source=weibo&utm_medium=shop";
const ACTIVE_LANDING =
  "https://pro.m.jd.com/mall/active/3A1B2C/index.html?sku=10162324507361&q=kw&babelChannel=ttt&cu=true&utm_campaign=m";

const JD_CONFIG: JdUnionConfig = {
  appKey: "jd-key",
  appSecret: "jd-secret-NEVER-LOG",
  pid: "1234567",
  siteId: "7654321",
  positionId: "99887766",
  apiUrl: "https://api.jd.com/routerjson",
  sceneId: "2",
  timeoutMs: 1_000,
  maxRetries: 0,
  qps: 100,
  cacheTtlMs: 1_000,
};

const noCache = <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn();
const allowAll = () => ({ ok: true, remaining: 100, retryAfter: 0 });

/** 京东联盟网关 stub：返回我方 clickURL */
const jdGatewayTransport: Transport = async () => ({
  status: 200,
  text: JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      result: JSON.stringify({
        code: "200",
        data: { clickURL: "https://union.click.jd.com/our-promo" },
      }),
    },
  }),
});

/** 三跳 stub：记录每跳的 url/headers，按脚本返回 302/200 */
function threeHopStub(options?: {
  hop1Location?: string;
  hop1Status?: number;
  hop2Text?: string;
  hop2Status?: number;
  hop3Location?: string;
  hop3Status?: number;
}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchNoRedirect: WeiboShopFetchNoRedirect = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const isJda = url.includes("/jda?");
    if (isJda) {
      return {
        status: options?.hop3Status ?? 302,
        location: options?.hop3Location ?? ITEM_LANDING,
      };
    }
    return {
      status: options?.hop1Status ?? 302,
      location: options?.hop1Location ?? JDC_URL,
    };
  };
  const fetchText: WeiboShopFetchText = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return {
      status: options?.hop2Status ?? 200,
      text: options?.hop2Text ?? `var hrl = '${JDA_URL}';`,
    };
  };
  return { calls, fetchNoRedirect, fetchText };
}

/* ---------------- isWeiboShopUrl ---------------- */

test("isWeiboShopUrl：恰为 shop.sc.weibo.com 才匹配", () => {
  assert.equal(isWeiboShopUrl(SHOP_URL), true);
  assert.equal(isWeiboShopUrl("http://shop.sc.weibo.com/h5/goods/index?iid=1"), true);
  assert.equal(isWeiboShopUrl("https://shop.sc.weibo.com/"), true);
  // 子域伪装防误匹配
  assert.equal(
    isWeiboShopUrl("https://evil.shop.sc.weibo.com.evil.com/h5/goods/index?iid=1"),
    false
  );
  assert.equal(isWeiboShopUrl("https://shop.sc.weibo.com.evil.com/"), false);
  assert.equal(isWeiboShopUrl("https://shop.sc.weibo.com@evil.com/"), false);
  // 非商城微博域与其余形态
  assert.equal(isWeiboShopUrl("https://weibo.com/u/123"), false);
  assert.equal(isWeiboShopUrl("https://t.cn/A6abcXyZ"), false);
  assert.equal(isWeiboShopUrl(""), false);
  assert.equal(isWeiboShopUrl("not-a-url"), false);
});

/* ---------------- cleanJdLanding ---------------- */

test("cleanJdLanding：剔除上游归因参数，保留定位参数", () => {
  const cleaned = cleanJdLanding(ITEM_LANDING);
  assert.equal(cleaned, "https://item.jd.com/10162324507361.html");
  const active = cleanJdLanding(ACTIVE_LANDING);
  assert.equal(
    active,
    "https://pro.m.jd.com/mall/active/3A1B2C/index.html?sku=10162324507361&q=kw&babelChannel=ttt"
  );
  assert.equal(cleanJdLanding("not-a-url"), "not-a-url");
});

/* ---------------- classifyJdLanding ---------------- */

test("classifyJdLanding：item / active / jd-other / 非京东域", () => {
  assert.deepEqual(classifyJdLanding("https://item.jd.com/10162324507361.html"), {
    kind: "item",
    landing: "https://item.jd.com/10162324507361.html",
  });
  assert.equal(
    classifyJdLanding("https://item.m.jd.com/product/10162324507361.html")?.kind,
    "item"
  );
  assert.equal(
    classifyJdLanding("https://pro.m.jd.com/mall/active/3A1B2C/index.html?sku=1")?.kind,
    "active"
  );
  assert.equal(classifyJdLanding("https://www.jd.com/")?.kind, "jd-other");
  assert.equal(classifyJdLanding("https://www.example.com/item/1.html"), null);
  assert.equal(classifyJdLanding(""), null);
});

test("classifyJdLanding 认定的每个 URL 都必被 extractJdMaterialId 接受", () => {
  const cases: Array<{
    url: string;
    kind: "item" | "active" | "jd-other" | null;
    materialType?: "sku" | "activity";
  }> = [
    { url: "https://item.jd.com/10162324507361.html", kind: "item", materialType: "sku" },
    { url: "https://item.m.jd.com/10162324507361.html?cu=true", kind: "item", materialType: "sku" },
    { url: "https://item.m.jd.com/product/10162324507361.html", kind: "item", materialType: "sku" },
    {
      url: "https://pro.jd.com/mall/active/3A1B2C/index.html?sku=1",
      kind: "active",
      materialType: "activity",
    },
    {
      url: "https://pro.m.jd.com/mall/active/3A1B2C/index.html?sku=1",
      kind: "active",
      materialType: "activity",
    },
    // 收紧后：非 pro(.m).jd.com 的活动路径与非 https 落地不再判 item/active
    { url: "https://m.jd.com/mall/active/3A1B2C/index.html", kind: "jd-other" },
    { url: "https://www.jd.com/mall/active/3A1B2C/index.html", kind: "jd-other" },
    { url: "https://shop.sc.weibo.com/h5/goods/index?iid=1", kind: null },
    { url: "http://item.jd.com/10162324507361.html", kind: null },
  ];
  for (const c of cases) {
    const got = classifyJdLanding(c.url);
    assert.equal(got?.kind ?? null, c.kind, `分类漂移：${c.url}`);
    if (got && got.kind !== "jd-other") {
      assert.equal(
        extractJdMaterialId(c.url)?.type,
        c.materialType,
        `classifyJdLanding 认定 ${c.kind} 的 URL 必须被 extractJdMaterialId 接受：${c.url}`
      );
    }
  }
});

/* ---------------- resolveWeiboShopLink ---------------- */

test("resolveWeiboShopLink：三跳成功（item 落地），蜘蛛 UA 与 Referer 口径正确", async () => {
  const { calls, fetchNoRedirect, fetchText } = threeHopStub();
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.ok && result.kind, "item");
  assert.equal(result.ok && result.landing, "https://item.jd.com/10162324507361.html");

  // 跳 1 必须蜘蛛 UA + no-follow 商品页；跳 2 桌面 UA jdc；跳 3 桌面 UA + Referer=jdc
  assert.equal(calls.length, 3, JSON.stringify(calls));
  assert.equal(calls[0]?.url, SHOP_URL);
  assert.equal(calls[0]?.headers["User-Agent"], SPIDER_UA);
  assert.equal(calls[1]?.url, JDC_URL);
  assert.equal(calls[1]?.headers["User-Agent"], DESKTOP_UA);
  assert.equal(calls[2]?.url, JDA_URL);
  assert.equal(calls[2]?.headers["User-Agent"], DESKTOP_UA);
  assert.equal(calls[2]?.headers["Referer"], JDC_URL);
});

test("resolveWeiboShopLink：三跳成功（active 会场落地）", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({
    hop3Location: ACTIVE_LANDING,
  });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.ok && result.kind, "active");
  assert.equal(
    result.ok && result.landing,
    "https://pro.m.jd.com/mall/active/3A1B2C/index.html?sku=10162324507361&q=kw&babelChannel=ttt"
  );
});

test("resolveWeiboShopLink：蜘蛛 UA 被挡到 SSO（非京东联盟域）→ fail", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({
    hop1Location: "https://passport.weibo.com/sso/login",
  });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.deepEqual(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /shop_redirect_not_union/);
});

test("resolveWeiboShopLink：商品页不重定向 → fail", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({ hop1Status: 200 });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.deepEqual(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /shop_no_redirect/);
});

test("resolveWeiboShopLink：jdc 无 var hrl → fail", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({ hop2Text: "<html>no hrl here</html>" });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.deepEqual(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /jdc_hrl_missing/);
});

test("resolveWeiboShopLink：jda 不返回 302 → fail", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({ hop3Status: 200 });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.deepEqual(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /jda_no_redirect/);
});

test("resolveWeiboShopLink：落地非京东域 → fail", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({
    hop3Location: "https://www.example.com/item/1.html",
  });
  const result = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect, fetchText });
  assert.deepEqual(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /landing_not_jd/);
});

test("resolveWeiboShopLink：失败 reason 固定 network_error，不回显 err.message 中的 URL/签名/中间链", async () => {
  const leakingMessage =
    "GET https://shop.sc.weibo.com/h5/goods/index?iid=10162324507361&sign=SECRET_SIG " +
    "redirect https://union-click.jd.com/jdc?e=&p=TOKEN failed";
  const fetchNoRedirect: WeiboShopFetchNoRedirect = async () => {
    throw new Error(leakingMessage);
  };
  const errResult = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect });
  assert.equal(errResult.ok, false);
  const reason = !errResult.ok ? errResult.reason : "";
  assert.match(reason, /^network_error\(Error\)$/);
  assert.ok(!reason.includes("shop.sc.weibo.com"), "reason 不得回显商城原链");
  assert.ok(!reason.includes("iid="), "reason 不得回显 iid 参数");
  assert.ok(!reason.includes("union-click.jd.com"), "reason 不得回显联盟中间链");
  assert.ok(!reason.includes("SECRET_SIG"), "reason 不得回显签名");

  const stringThrow: WeiboShopFetchNoRedirect = async () => {
    throw `boom ${leakingMessage}`;
  };
  const strResult = await resolveWeiboShopLink(SHOP_URL, { fetchNoRedirect: stringThrow });
  assert.equal(strResult.ok, false);
  assert.equal(!strResult.ok ? strResult.reason : "", "network_error(Error)");
});

test("resolveWeiboShopLink：非微博商城链接直接 fail，零请求", async () => {
  const { calls, fetchNoRedirect, fetchText } = threeHopStub();
  const result = await resolveWeiboShopLink("https://weibo.com/u/123", {
    fetchNoRedirect,
    fetchText,
  });
  assert.deepEqual(result.ok, false);
  assert.equal(calls.length, 0, "非商城链接不得发出任何请求");
});

/* ---------------- affiliate.ts 集成 ---------------- */

function affiliateOpts(weibo: {
  fetchNoRedirect: WeiboShopFetchNoRedirect;
  fetchText: WeiboShopFetchText;
}) {
  return {
    postId: 24907,
    jd: {
      config: JD_CONFIG,
      transport: jdGatewayTransport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    weiboShop: weibo,
  };
}

test("统一入口：微博商城链接解析 → 京东转链 → raw_url 落微博商城原链", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub();
  const results = await convertAffiliateLinks(
    `拍这个 ${SHOP_URL} 速冲`,
    affiliateOpts({ fetchNoRedirect, fetchText })
  );

  assert.equal(results.length, 1, JSON.stringify(results));
  const link = results[0];
  assert.equal(link?.provider, "jd");
  assert.equal(link?.status, "converted");
  assert.equal(link?.rawUrl, SHOP_URL, "raw_url 必须是微博商城原链");
  assert.equal(link?.targetUrl, "https://union.click.jd.com/our-promo");
  assert.equal(link?.label, "去京东购买");
  // union-click / jda 中间链绝不落库：结果里不得出现任何中间链形态
  for (const result of results) {
    assert.ok(!result.rawUrl.includes("union-click.jd.com/jdc"), "jdc 中间链不得落库");
    assert.ok(!result.rawUrl.includes("/jda?"), "jda 中间链不得落库");
    assert.ok(!String(result.targetUrl).includes("union-click.jd.com/jda"));
  }
});

test("统一入口：微博商城解析失败维持现状——不转链、不产出结果", async () => {
  const { fetchNoRedirect, fetchText } = threeHopStub({
    hop1Location: "https://passport.weibo.com/sso/login",
  });
  const results = await convertAffiliateLinks(
    `拍这个 ${SHOP_URL} 速冲`,
    affiliateOpts({ fetchNoRedirect, fetchText })
  );
  assert.deepEqual(results, [], JSON.stringify(results));
});

test("统一入口：京东未配置时微博商城链接零解析零请求", async () => {
  let called = 0;
  const fetchNoRedirect: WeiboShopFetchNoRedirect = async () => {
    called += 1;
    return { status: 302, location: JDC_URL };
  };
  const results = await convertAffiliateLinks(`拍这个 ${SHOP_URL} 速冲`, {
    postId: 24907,
    pdd: { config: null },
    tb: { config: null },
    weiboShop: { fetchNoRedirect },
  });
  assert.deepEqual(results, []);
  assert.equal(called, 0, "京东未配置时不得发起微博商城解析请求");
});

/* ---------------- 防回归：中间链不落库（静态检查） ---------------- */

test("affiliate.ts / weibo-shop.ts 不把 union-click / jda 当落库 raw_url（源码口径锁定）", () => {
  const affiliateSource = readSource("src/lib/affiliate.ts");
  // 重映射逻辑必须存在：京东落地页转链结果按 landingKey 把 raw_url 换回微博商城原链
  assert.match(
    affiliateSource,
    /weiboLandingByLandingKey\.get\(stripTrackingParams\(result\.rawUrl\)\)/
  );
  assert.match(
    affiliateSource,
    /return weiboRaw \? \{ \.\.\.result, rawUrl: weiboRaw \} : result;/
  );
  const weiboSource = readSource("src/lib/weibo-shop.ts");
  // 解析层产出的 landing 必须是京东落地（classifyJdLanding 拒绝非京东域），中间链不外泄
  assert.match(weiboSource, /classifyJdLanding\(landingRaw\)/);
});

/* ---------------- html.ts 正文渲染：微博商城链接走 /jump ---------------- */

const RENDER_POST_ID = 24907;

test("renderContent：详情页正文里的微博商城链接走 /jump（post_links 有我方 provider='jd' 行）", () => {
  // 前置：affiliate.ts 已把商城链接解析转链落库，post_links 存在同 raw_url（SHOP_URL）、
  // provider='jd' 的我方推广行（见上方「统一入口」用例的 rawUrl 断言口径）。
  // 渲染层不查库，只凭白名单 + postId 生成 /jump 中转；/jump 按 provider 判定放行我方行。
  const out = renderContent(`拍这个 ${SHOP_URL} 速冲`, RENDER_POST_ID);
  const expected = `href="/jump?u=${encodeURIComponent(SHOP_URL)}&amp;p=${RENDER_POST_ID}"`;
  assert.ok(out.includes(expected), `应生成带 p 的 /jump 中转：${out}`);
  assert.ok(!out.includes(`href="${SHOP_URL}"`), "不得直连商城原链");
  // 锚文本仍是原链本体（长度 <= LONG_URL_CHARS=80）
  assert.ok(out.includes(`>${SHOP_URL}</a>`), `锚文本必须是商城原链：${out}`);
});

test("renderContent：无对应 post_links 行时仍生成 /jump（安全性由 /jump provider 闸门兜底）", () => {
  // 现行 shouldJumpViaPost 的实际行为：渲染层不查 post_links，白名单内 + 有 postId
  // 就产出 /jump?u=...&p=...；库内没有同 raw_url 的我方转链行时，/jump 的 provider
  // 判定会把该链接弹回详情页（不会 302 到上游残留链）。渲染产物本身是安全的，
  // 因此这里锁定「仍生成 /jump、不直连原链」这一行为即可。
  const out = renderContent(`拍这个 ${SHOP_URL} 速冲`, RENDER_POST_ID);
  const expected = `href="/jump?u=${encodeURIComponent(SHOP_URL)}&amp;p=${RENDER_POST_ID}"`;
  assert.ok(out.includes(expected), `无映射行也应生成 /jump（由 /jump 拦截）：${out}`);
  assert.ok(!out.includes(`href="${SHOP_URL}"`), "不得直连商城原链");
  // 无帖子上下文（活动页等）保持直连既有行为
  const noPost = renderContent(`拍这个 ${SHOP_URL} 速冲`);
  assert.ok(noPost.includes(`href="${SHOP_URL}"`), "无 postId 上下文应保持直连");
  assert.ok(!noPost.includes("/jump?"));
});

/* ---------------- 回填脚本 self-test ---------------- */

test("weibo-shop-backfill.mjs convert 装配必须带真实 transport 与 subUnionId（源码口径锁定）", () => {
  // 2026-12-31 生产回填事故：裸调 convertJdShortLinks(landing) → 默认 NOOP_TRANSPORT
  // （零网络恒 failed）且无 subUnionId（真实请求网关回 2001215「pid 的第一段与您的
  // unionId 不能相同」，official-rank.ts 归因位留痕同款）→ 1570 解析成功全转链失败。
  // 修复口径与 affiliate.ts 京东任务一致：transport=createFetchTransport()、
  // subUnionId=`post_${postId}`（与 ingest 归因同路）。
  const src = readSource("scripts/weibo-shop-backfill.mjs");
  assert.match(src, /createFetchTransport\(\)/, "convert 装配必须注入真实网络 transport");
  assert.match(src, /subUnionId:\s*`post_\$\{postId\}`/, "convert 装配必须带 post_<id> 归因位");
  assert.match(src, /deps\.convert\(landing, post\.id\)/, "调用点必须传 postId 供归因位组装");
});

test("weibo-shop-backfill.mjs --self-test 全绿（stub，不打网络）", () => {
  const res = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      path.join(ROOT, "scripts", "weibo-shop-backfill.mjs"),
      "--self-test",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 120_000 }
  );
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /SELF-TEST OK/);
});
