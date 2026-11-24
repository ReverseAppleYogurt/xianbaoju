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
