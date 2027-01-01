import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// 与其它统计类测试一致：源码里用的是无扩展名相对导入（Next 侧正常），
// node --experimental-strip-types 直跑时需要这个 loader 才能解析。
register("./support/loader.mjs", import.meta.url);

const stat = await import("../src/lib/stat.ts");
const collect = await import("../src/lib/stat-collect.ts");

/**
 * 引用型 AI 爬虫与 AI 来源归类（2026-11-24）。
 *
 * 背景：robots 已放行 GPTBot / OAI-SearchBot / ChatGPT-User / ClaudeBot / Claude-Web / PerplexityBot，
 * 但统计侧原先既不识别这些 UA（被当真实 PV 计入 pageview），也不区分 AI 来源，
 * 导致「GEO 到底有没有带来引用与回链」无法度量。
 */

const AI_UAS = [
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
  "Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)",
  "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
  "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  "Mozilla/5.0 (compatible; Claude-Web/1.0)",
  "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
];

test("AI 引用型爬虫计入 crawler，不再污染 PV", () => {
  for (const ua of AI_UAS) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    assert.notEqual(collect.crawlerBrand(ua), "", `${ua} 应有稳定品牌短名`);
  }
  // 品牌短名必须无空格（进 source 列做 GROUP BY）
  for (const ua of AI_UAS) {
    const brand = collect.crawlerBrand(ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), brand);
  }
});

test("AI 品牌映射稳定：OpenAI / Anthropic / Perplexity 三组", () => {
  assert.equal(collect.crawlerBrand(AI_UAS[0]), "OpenAI");
  assert.equal(collect.crawlerBrand(AI_UAS[1]), "OpenAI");
  assert.equal(collect.crawlerBrand(AI_UAS[2]), "ChatGPT-User");
  assert.equal(collect.crawlerBrand(AI_UAS[3]), "Anthropic");
  assert.equal(collect.crawlerBrand(AI_UAS[4]), "Anthropic");
  assert.equal(collect.crawlerBrand(AI_UAS[5]), "Perplexity");
});

test("真实浏览器与自家探针仍不计爬虫（避免误伤 PV）", () => {
  for (const ua of [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    "xianbaoju-smoke/1.0",
    "nodejs-client/1.0",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), false, ua);
  }
});

test("classifyTraffic：AI 站点引用归为 ai，且只落 hostname", () => {
  const url = new URL("https://xianbaoju.com/p/1");
  const cases: Array<[string, string]> = [
    ["https://chatgpt.com/c/abc?token=SECRET", "chatgpt.com"],
    ["https://www.perplexity.ai/search/xyz", "www.perplexity.ai"],
    ["https://claude.ai/chat/1", "claude.ai"],
    ["https://gemini.google.com/app", "gemini.google.com"],
    ["https://www.doubao.com/thread/1", "www.doubao.com"],
  ];
  for (const [referer, host] of cases) {
    const out = stat.classifyTraffic(referer, url);
    assert.equal(out.sourceType, "ai", referer);
    assert.equal(out.source, host);
    assert.ok(!JSON.stringify(out).includes("SECRET"), "不得落 query token");
  }
});

test("classifyTraffic：AI 归类不影响既有 search / external / direct 口径", () => {
  const url = new URL("https://xianbaoju.com/p/1");
  assert.deepEqual(stat.classifyTraffic("https://www.baidu.com/s?wd=x", url), {
    sourceType: "search",
    source: "www.baidu.com",
  });
  assert.deepEqual(stat.classifyTraffic("https://weibo.com/status/1", url), {
    sourceType: "external",
    source: "weibo.com",
  });
  assert.deepEqual(stat.classifyTraffic(null, url), { sourceType: "direct", source: "" });
});

/* 2026-12-23 与 AI 爬虫策略放行组对齐的新增 UA（全部新增断言，不改旧断言） */
const AI_UAS_202612 = [
  "Mozilla/5.0 (compatible; Claude-SearchBot/1.0; +https://anthropic.com/claude-searchbot)",
  "Mozilla/5.0 (compatible; Claude-User/1.0; +https://anthropic.com/claude-user)",
  "Mozilla/5.0 (compatible; Claude-Agent/1.0)",
  "Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  "Mozilla/5.0 (compatible; Meta-ExternalFetcher/1.0)",
  "Mozilla/5.0 (compatible; OAI-AdsBot/1.0; +https://openai.com/adsbot)",
];

test("AI 用户代访 / 搜索 / 良性 UA 计入 crawler，且有稳定无空格品牌短名", () => {
  for (const ua of AI_UAS_202612) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    const brand = collect.crawlerBrand(ua);
    assert.ok(brand.length > 0, `${ua} 应有稳定品牌短名`);
    assert.ok(!brand.includes(" "), `${ua} 品牌短名不得含空格：${brand}`);
  }
  // 放行组补齐后仍不得误伤真实浏览器
  assert.equal(
    collect.isCrawlerUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36"
    ),
    false,
    "正常 Chrome UA 仍非爬虫"
  );
});

/* 2026-12-29 清单外 AI/SEO 抓取与无头池统计降噪（纯追加，不改既有断言） */

const AI_CRAWLERS_20261229: Array<[string, string]> = [
  ["Mozilla/5.0 (compatible; ExaSearchBot/1.0)", "Exa"],
  ["Mozilla/5.0 (compatible; YangmaoRadar/1.0)", "YangmaoRadar"],
  ["Mozilla/5.0 (compatible; Muse hybrid monitor/1.0)", "MuseMonitor"],
  ["Mozilla/5.0 (compatible; YandexImages/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexMobileBot/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexMetrika/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexRenderResourcesBot/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexVideo/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexAccessibilityBot/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexMarket/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexSitelinks/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexAdNet/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; YandexSearchShop/1.0)", "Yandex"],
  ["Mozilla/5.0 (compatible; GoogleOther/1.0)", "Google"],
  ["FeedFetcher-Google/1.0", "Google"],
  ["Mozilla/5.0 (compatible; GoogleTranslate/1.0)", "Google"],
  ["msnbot/2.0", "Bing"],
  ["Mozilla/5.0 (compatible; adidxbot/1.0)", "Bing"],
  ["MicrosoftPreview/1.0", "Bing"],
  ["Mozilla/5.0 (compatible; Bing-Evergreen/1.0)", "Bing"],
  ["Mozilla/5.0 (compatible; Applebot-Extended/1.0)", "Apple-Extended"],
  ["Scrapy/2.11 (+https://scrapy.org)", "Scrapy"],
  ["Mozilla/5.0 (compatible; PhantomJS/2.1.1)", "PhantomJS"],
  ["JinaReaderBot/1.0", "JinaReaderBot"],
  ["Mozilla/5.0 (compatible; Firecrawl/1.0)", "Firecrawl"],
  ["Mozilla/5.0 (compatible; Diffbot/3.0)", "Diffbot"],
  ["Mozilla/5.0 (compatible; DataForSeoBot/1.0)", "DataForSeoBot"],
  ["Mozilla/5.0 (compatible; BLEXBot/1.0)", "BLEXBot"],
  ["Mozilla/5.0 (compatible; MojeekBot/1.0)", "MojeekBot"],
  ["Mozilla/5.0 (compatible; SeznamBot/4.0)", "SeznamBot"],
  ["Mozilla/5.0 (compatible; MistralAI-User/1.0)", "MistralAI-User"],
  [
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/116.0 Safari/537.36",
    "HeadlessChrome",
  ],
];

test("2026-12-29 取证清单外爬虫：isCrawlerUserAgent 命中且品牌短名稳定无空格", () => {
  assert.equal(AI_CRAWLERS_20261229.length, 32);
  for (const [ua, brand] of AI_CRAWLERS_20261229) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    assert.equal(collect.crawlerBrand(ua), brand, ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), `${ua} 品牌含空格：${brand}`);
  }
  // 既有 AI 引用型品牌与真实浏览器/假样本不漂移
  assert.equal(collect.crawlerBrand(AI_UAS[0]), "OpenAI");
  assert.equal(collect.crawlerBrand(AI_UAS_202612[3]), "Perplexity");
  assert.equal(collect.crawlerBrand("Applebot/2.1"), "Apple");
  for (const ua of [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    "xianbaoju-smoke/1.0",
    "nodejs-client/1.0",
    "Mozilla/5.0 (compatible; MyBot curl/7.88.1)",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), false, ua);
    assert.equal(collect.crawlerBrand(ua), "", ua);
  }
});

test("无头浏览器池精确指纹：识别 Chrome/116 无头 UA，不误伤真实 Chrome 与 iPhone", () => {
  assert.equal(
    collect.isHeadlessBrowserUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36"
    ),
    true
  );
  assert.equal(
    collect.isHeadlessBrowserUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36"
    ),
    true
  );
  for (const ua of [
    null,
    undefined,
    "",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
  ]) {
    assert.equal(collect.isHeadlessBrowserUserAgent(ua), false, String(ua));
  }
  assert.deepEqual(collect.pvHumanBurstConfig(), { maxPaths: 5, windowMs: 2000 });
  assert.equal(collect.evaluatePvHumanBurst([{ path: "/p/1", at: 1000 }], 2999, 2, 2000), false);
  assert.equal(
    collect.evaluatePvHumanBurst(
      [
        { path: "/p/1", at: 1000 },
        { path: "/p/2", at: 1000 },
      ],
      2999,
      2,
      2000
    ),
    true
  );
});

/* 2027-01-01 杂鱼爬虫：USELESS_BOT_TOKENS 23 个 token 对齐（UA 样本取自生产 access log 实捕，全部新增断言） */
const JUNK_UAS_20270101: Array<[string, string]> = [
  ["Mozilla/5.0 (compatible; YangmaoRadar/1.0)", "YangmaoRadar"],
  ["Mozilla/5.0 (compatible; YangmaoDaily/1.0; +https://dsh.fuqiba.com/yangmao/)", "yangmao"],
  ["KabbiYangmaoCollector/1.0 (+personal intel collector; public feeds only)", "kabbi"],
  [
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; KeenableBot/1.0; +https://keenable.ai/bot)",
    "Keenable",
  ],
  [
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Keenable-User/1.0; +https://keenable.ai/bot)",
    "Keenable",
  ],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) LocalCouponReader/1.0", "localcoupon"],
  [
    "Mozilla/5.0 (Windows NT; Windows NT 10.0; zh-CN) WindowsPowerShell/5.1.19041.6456",
    "powershell",
  ],
  ["newspaper/0.9.5", "newspaper"],
  ["undici", "undici"],
  ["Go-http-client/1.1", "gohttp"],
  ["Mozilla/5.0 (compatible; Infrawatch/1.0; +https://infrawat.ch/)", "infrawatch"],
  ["Mozilla/5.0 (compatible; GenomeCrawlerd/1.0; +https://www.nokia.com/genomecrawler)", "genome"],
  [
    "Mozilla/5.0 (compatible; SERankingBacklinksBot/1.0; +https://seranking.com/backlinks-crawler)",
    "SERanking",
  ],
  ["Mozilla/5.0 (compatible; Odin; https://docs.getodin.com/)", "odin"],
  ["Mozilla/5.0 zgrab/0.x", "zgrab"],
  ["Mozilla/5.0 (compatible; ReconX-L2S/1.0)", "reconx"],
  [
    "visionheight.com/scan Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0.0.0 Safari/537.36",
    "visionheight",
  ],
  ["Mozilla/5.0 (compatible; MuseSpace/1.0)", "muse"],
  ["Muse-PersonalAgent/0.3", "muse"],
  ["LitePrice/1.0 (public price reader)", "liteprice"],
  ["DealWatch/1.0 (personal subscription reader)", "dealwatch"],
  ["ShiQuan/1.0 Android personal coupon reader", "shiquan"],
  ["Mozilla/5.0 (compatible; Nmap Scripting Engine; https://nmap.org/book/nse.html)", "nmap"],
  ["FreebieRadar/2.1 (public activity reader)", "freebie"],
  ["FreebieRadar-PublicReview/1.0", "freebie"],
];

test("2027-01-01 杂鱼爬虫 23 个 token：isCrawlerUserAgent 命中且品牌短名稳定无空格", () => {
  assert.equal(JUNK_UAS_20270101.length, 25);
  for (const [ua, brand] of JUNK_UAS_20270101) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    assert.equal(collect.crawlerBrand(ua), brand, ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), `${ua} 品牌含空格：${brand}`);
  }
  // 家族泛化不得吞掉既有具体短名：具体品牌映射仍在泛化正则之前命中
  assert.equal(collect.crawlerBrand("Mozilla/5.0 (compatible; YangmaoRadar/1.0)"), "YangmaoRadar");
  assert.equal(collect.crawlerBrand("Mozilla/5.0 Muse hybrid monitor"), "MuseMonitor");
  assert.equal(collect.crawlerBrand("KeenableBot/1.0"), "Keenable");
  assert.equal(collect.crawlerBrand("SERankingBacklinksBot/1.0"), "SERanking");
  // 真实浏览器与假样本不漂移
  const realChrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
  assert.equal(collect.isCrawlerUserAgent(realChrome), false, "正常 Chrome UA 仍非爬虫");
  assert.equal(collect.crawlerBrand(realChrome), "", "正常 Chrome UA 无品牌");
  assert.equal(collect.isCrawlerUserAgent(null), false);
});
