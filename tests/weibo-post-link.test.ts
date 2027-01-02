import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

import { convertAffiliateLinks } from "../src/lib/affiliate.ts";
import type { JdUnionConfig, Transport } from "../src/lib/jd-union.ts";
import { SPIDER_UA } from "../src/lib/weibo-shop.ts";
import {
  extractWeiboPostLinks,
  isWeiboPostUrl,
  resolveWeiboPostCandidates,
} from "../src/lib/weibo-post-link.ts";
import type { WeiboPostFetchNoRedirect, WeiboPostFetchText } from "../src/lib/weibo-post-link.ts";

register("./support/loader.mjs", import.meta.url);

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/* ---------------- 公共夹具 ---------------- */

const POST_ACTIVE = "https://weibo.com/3194506490/RulMKfe1f";
const POST_ACTIVE_2 = "https://weibo.com/2794284831/RulCG9pFm";
const POST_TAOBAO = "https://weibo.com/6672381888/PtAbqDWSq";
const POST_SCLICK_TB = "https://weibo.com/2794284831/Rv7XLhS4y";
const POST_NO_URL = "https://weibo.com/5748988380/R162elnfp";
const ACTIVE_LANDING = "https://pro.m.jd.com/mall/active/VAjs3vpayA513UwxL5XC4eGBXqY/index.html";
const SKU_LANDING = "https://item.jd.com/10162324507361.html";
const PROMO = "https://union.click.jd.com/our-promo";

const SCLICK_JD = `https://shop.sc.weibo.com/h5/sclick/index?sign=a5414d00&url=${encodeURIComponent(
  "https://union-click.jd.com/jdc?e=&p=JDCPLACE"
)}`;
const SCLICK_TB = `https://shop.sc.weibo.com/h5/sclick/index?sign=597f638d&url=${encodeURIComponent(
  "https://s.click.taobao.com/2G0kWBh"
)}`;
const SINAURL_TB = `https://weibo.cn/sinaurl?u=${encodeURIComponent("https://m.tb.cn/h.QZCPYr8")}`;
const SINAURL_TCN = `https://weibo.cn/sinaurl?u=${encodeURIComponent("https://t.cn/A6abcXyZ")}`;
const TCN_ACTIVE = "https://t.cn/A6abcXyZ";

const JD_CONFIG: JdUnionConfig = {
  appKey: "jd-key",
  appSecret: "jd-secret-NEVER-LOG",
  pid: "1234567",
  siteId: "7654321",
  positionId: "99887766",
  apiUrl: "https://api.jd.com/routerjson",
  sceneId: "1",
  timeoutMs: 1_000,
  maxRetries: 0,
  qps: 100,
  cacheTtlMs: 1_000,
};

const jdRequests: string[] = [];
const jdGatewayTransport: Transport = async (req) => {
  jdRequests.push(String(req.body ?? ""));
  return {
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({
          code: "200",
          data: { clickURL: PROMO },
        }),
      },
    }),
  };
};

/** 构造 $render_data（含嵌套对象与含 `]` 的字符串，验证方括号配平而非正则截断） */
function renderDataHtml(text: string, uid = "3194506490", bid = "RulMKfe1f"): string {
  const payload = [
    {
      status: {
        bid,
        mid: "5372335863628813",
        user: { id: uid },
        text,
        extra: { note: "a ] bracket inside string" },
      },
    },
  ];
  return `<!doctype html><script>var $render_data = ${JSON.stringify(payload)};</script>`;
}

/** 三跳 stub（shop.sc.weibo.com → jdc → jda → 京东落地），记录调用链 */
function shopThreeHopStub(landing: string) {
  const calls: string[] = [];
  const fetchNoRedirect: WeiboPostFetchNoRedirect = async (url) => {
    calls.push(`noRedirect:${url}`);
    if (url.includes("/jda?")) return { status: 302, location: landing };
    return { status: 302, location: "https://union-click.jd.com/jdc?e=&p=PLACE" };
  };
  const fetchText: WeiboPostFetchText = async (url) => {
    calls.push(`text:${url}`);
    return {
      status: 200,
      text: "var hrl = 'https://union-click.jd.com/jda?e=&p=PLACE';",
    };
  };
  return { calls, fetchNoRedirect, fetchText };
}

function ssrStub(htmlByUrl: Record<string, string>) {
  const calls: { url: string; ua: string }[] = [];
  const fetchText: WeiboPostFetchText = async (url, init) => {
    calls.push({ url, ua: init.headers["User-Agent"] ?? "" });
    return { status: 200, text: htmlByUrl[url] ?? "" };
  };
  return { calls, fetchText };
}

/* ---------------- 两形态抽取 ---------------- */

test("isWeiboPostUrl：只认 weibo.com/<uid>/<bid> 与 m.weibo.cn/detail/<id>，拒绝 13 位 mid", () => {
  assert.equal(isWeiboPostUrl(POST_ACTIVE), true);
  assert.equal(isWeiboPostUrl("https://www.weibo.com/3194506490/RulMKfe1f?utm_source=x"), true);
  assert.equal(isWeiboPostUrl("https://m.weibo.cn/detail/RulMKfe1f"), true);
  assert.equal(isWeiboPostUrl("https://m.weibo.cn/detail/5372335863628813"), false);
  // 13 位数字 mid 落「微博-出错了」，不支持
  assert.equal(isWeiboPostUrl("https://weibo.com/5748988380/5302615305094255"), false);
  assert.equal(isWeiboPostUrl("https://weibo.com/detail/5302615305094255"), false);
  // 子域伪装 / userinfo / 非白名单形态
  assert.equal(isWeiboPostUrl("https://weibo.com.evil.com/3194506490/RulMKfe1f"), false);
  assert.equal(isWeiboPostUrl("https://evil@weibo.com/3194506490/RulMKfe1f"), false);
  assert.equal(isWeiboPostUrl("https://m.weibo.cn/detail/RulMKfe1f.evil.com"), false);
  assert.equal(isWeiboPostUrl("https://shop.sc.weibo.com/h5/goods/index?iid=1"), false);
  assert.equal(isWeiboPostUrl(""), false);
});

test("extractWeiboPostLinks：两形态 + 锚点 + 去重 + 单轮实体解码", () => {
  const content = [
    `直出 ${POST_ACTIVE}?utm_source=a`,
    `同 bid 去重 ${POST_ACTIVE}`,
    `<a href="https://m.weibo.cn/detail/Rv7XLhS4y?utm_source=b&amp;x=1">网页链接</a>`,
    `13位不支持 https://weibo.com/5748988380/5302615305094255`,
    `&amp;lt;a href=&amp;quot;https://weibo.com/3194506490/RulCG9pFm&amp;quot;&amp;gt;`,
  ].join("\n");
  assert.deepEqual(extractWeiboPostLinks(content), [
    POST_ACTIVE,
    "https://m.weibo.cn/detail/Rv7XLhS4y",
  ]);
  // 单轮解码：&amp;lt; 只解成 &lt;，不得还原成 <a 标签（二次解码会误抽该 permalink）
  assert.equal(
    extractWeiboPostLinks(
      "&amp;lt;a href=&amp;quot;https://weibo.com/3194506490/RulCG9pFm&amp;quot;&amp;gt;"
    ).length,
    0
  );
});

test("13 位数字 mid 的 m.weibo.cn/detail 不被识别，resolveWeiboPostCandidates 零 fetchText", async () => {
  assert.equal(isWeiboPostUrl("https://m.weibo.cn/detail/1234567890123"), false);
  assert.deepEqual(extractWeiboPostLinks("https://m.weibo.cn/detail/1234567890123"), []);
  const ssr = ssrStub({});
  const r = await resolveWeiboPostCandidates(["https://m.weibo.cn/detail/1234567890123"], {
    fetchText: ssr.fetchText,
    fetchNoRedirect: async () => {
      throw new Error("13 位 mid 不得发起落地跳转");
    },
    resolve: async () => {
      throw new Error("13 位 mid 不得发起短链解析");
    },
  });
  assert.equal(ssr.calls.length, 0, "13 位 mid 不得触发 SSR fetchText");
  assert.equal(r.stats.permalinks, 0);
  assert.equal(r.landings.size, 0);
});

/* ---------------- $render_data / $CONFIG / 单轮解码 ---------------- */

test("resolveWeiboPostCandidates：$render_data 方括号配平 + detail 归一化 + sclick 三跳 active", async () => {
  const inner = `<a href="${SCLICK_JD}">网页链接</a>`;
  const html = renderDataHtml(inner, "3194506490", "RulMKfe1f");
  const ssr = ssrStub({ "https://m.weibo.cn/detail/RulMKfe1f": html });
  const shop = shopThreeHopStub(ACTIVE_LANDING);
  const r = await resolveWeiboPostCandidates(["https://m.weibo.cn/detail/RulMKfe1f"], {
    fetchText: async (url, init) => {
      if (url.startsWith("https://m.weibo.cn/detail/")) return ssr.fetchText(url, init);
      return shop.fetchText(url, init);
    },
    fetchNoRedirect: shop.fetchNoRedirect,
  });
  assert.deepEqual([...r.landings.entries()], [[ACTIVE_LANDING, POST_ACTIVE]]);
  assert.equal(r.stats.ssrOk, 1);
  assert.equal(r.stats.active, 1);
  assert.equal(ssr.calls.length, 1);
  assert.equal(ssr.calls[0].ua, SPIDER_UA);
  assert.ok(
    shop.calls.some((c) => c.includes("/jdc?")),
    "union-click.jd.com/jdc 交 resolveWeiboShopLink 三跳"
  );
  assert.ok(
    shop.calls.some((c) => c.includes("/jda?")),
    "应走 jda 第三跳"
  );
});

test("resolveWeiboPostCandidates：$render_data 单字段正则兜底与 HTML 实体单轮解码", async () => {
  const raw = `var $render_data = [{ "status": { "text": "领券 <a href=\\"${SCLICK_JD}\\">网页链接</a> &amp;lt;script&amp;gt;" } }];`;
  const ssr = ssrStub({ [POST_ACTIVE]: raw });
  const shop = shopThreeHopStub(ACTIVE_LANDING);
  const r = await resolveWeiboPostCandidates([POST_ACTIVE], {
    fetchText: async (url, init) =>
      url === POST_ACTIVE ? ssr.fetchText(url, init) : shop.fetchText(url, init),
    fetchNoRedirect: shop.fetchNoRedirect,
  });
  assert.deepEqual([...r.landings.entries()], [[ACTIVE_LANDING, POST_ACTIVE]]);
});

test("resolveWeiboPostCandidates：$CONFIG / <a href> SSR 路径", async () => {
  const html = `<html><!-- $CONFIG --><a href="${SCLICK_JD}">网页链接</a></html>`;
  const ssr = ssrStub({ [POST_ACTIVE]: html });
  const shop = shopThreeHopStub(ACTIVE_LANDING);
  const r = await resolveWeiboPostCandidates([POST_ACTIVE], {
    fetchText: async (url, init) =>
      url === POST_ACTIVE ? ssr.fetchText(url, init) : shop.fetchText(url, init),
    fetchNoRedirect: shop.fetchNoRedirect,
  });
  assert.deepEqual([...r.landings.entries()], [[ACTIVE_LANDING, POST_ACTIVE]]);
});

/* ---------------- 包装链顺序与反例 ---------------- */

test("包装链顺序 sinaurl → sclick → t.cn：sinaurl 包 t.cn 最后跟随", async () => {
  const html = renderDataHtml(`<a href="${SINAURL_TCN}">网页链接</a>`);
  const ssr = ssrStub({ [POST_ACTIVE]: html });
  const resolveCalls: string[] = [];
  const r = await resolveWeiboPostCandidates([POST_ACTIVE], {
    fetchText: ssr.fetchText,
    fetchNoRedirect: async () => ({ status: 200 }),
    resolve: async (url) => {
      resolveCalls.push(url);
      return ACTIVE_LANDING;
    },
  });
  assert.deepEqual(resolveCalls, [TCN_ACTIVE]);
  assert.deepEqual([...r.landings.entries()], [[ACTIVE_LANDING, POST_ACTIVE]]);
});

test("反例 Rv7XLhS4y：sclick 的 url= 包淘宝券必须 skip_taobao，不得follow三跳", async () => {
  const html = renderDataHtml(
    `<a href="${SCLICK_TB}">网页链接</a><a href="${SKU_LANDING}">商品</a>`,
    "2794284831",
    "Rv7XLhS4y"
  );
  const ssr = ssrStub({ [POST_SCLICK_TB]: html });
  let shopCalls = 0;
  const r = await resolveWeiboPostCandidates([POST_SCLICK_TB], {
    fetchText: ssr.fetchText,
    fetchNoRedirect: async () => {
      shopCalls += 1;
      return { status: 200 };
    },
  });
  assert.equal(r.landings.size, 0);
  assert.ok(r.stats.skip_taobao >= 1, JSON.stringify(r.stats));
  assert.equal(r.stats.skip_sku >= 1, true);
  assert.equal(shopCalls, 0, "淘宝券与 SKU 均不得触发落地跳转");
});

test("sclick 内层已是京东落地直接分类；sinaurl 包淘宝短链 skip_taobao", async () => {
  const directSclick = `https://shop.sc.weibo.com/h5/sclick/index?sign=x&url=${encodeURIComponent(
    ACTIVE_LANDING
  )}`;
  const html1 = renderDataHtml(`<a href="${directSclick}">直达</a>`);
  const ssr1 = ssrStub({ [POST_ACTIVE_2]: html1 });
  const r1 = await resolveWeiboPostCandidates([POST_ACTIVE_2], {
    fetchText: ssr1.fetchText,
    fetchNoRedirect: async () => {
      throw new Error("不应发起跳转");
    },
  });
  assert.deepEqual([...r1.landings.entries()], [[ACTIVE_LANDING, POST_ACTIVE_2]]);

  const html2 = renderDataHtml(`<a href="${SINAURL_TB}">淘宝券</a>`, "6672381888", "PtAbqDWSq");
  const ssr2 = ssrStub({ [POST_TAOBAO]: html2 });
  const r2 = await resolveWeiboPostCandidates([POST_TAOBAO], {
    fetchText: ssr2.fetchText,
    fetchNoRedirect: async () => {
      throw new Error("不应发起跳转");
    },
  });
  assert.equal(r2.landings.size, 0);
  assert.equal(r2.stats.skip_taobao, 1);
});

/* ---------------- active-only 与拆分计数 ---------------- */

test("active-only：淘宝券/纯口令/SKU/jd-other 一律静默 skip 并拆分计数", async () => {
  const noUrlHtml = renderDataHtml(
    "新一天又1张6-3红包先领取<br />淘宝APP-我的-会员中心",
    "5748988380",
    "R162elnfp"
  );
  const ssr = ssrStub({ [POST_NO_URL]: noUrlHtml });
  const r = await resolveWeiboPostCandidates([POST_NO_URL], { fetchText: ssr.fetchText });
  assert.equal(r.landings.size, 0);
  assert.equal(r.stats.skip_no_url, 1);
  assert.equal(r.stats.ssrOk, 1);

  const mixedHtml = renderDataHtml(
    [
      `<a href="${SCLICK_TB}">淘宝券</a>`,
      `<a href="${SINAURL_TB}">淘宝短链</a>`,
      `<a href="${SKU_LANDING}">SKU</a>`,
      `<a href="https://a.jd.com/other.html">jd-other</a>`,
    ].join(" "),
    "2794284831",
    "Rv7XLhS4y"
  );
  const ssr2 = ssrStub({ [POST_SCLICK_TB]: mixedHtml });
  const r2 = await resolveWeiboPostCandidates([POST_SCLICK_TB], { fetchText: ssr2.fetchText });
  assert.equal(r2.landings.size, 0);
  assert.ok(r2.stats.skip_taobao >= 2, JSON.stringify(r2.stats));
  assert.equal(r2.stats.skip_sku, 1);
  assert.equal(r2.stats.skip_other >= 1, true);
  assert.equal(r2.stats.failed_resolve, 0);
});

/* ---------------- affiliate.ts 重映射与中间链不落库 ---------------- */

test("affiliate.ts：正文 permalink 解析结果重映射 raw_url，中间链不落库，subUnionId=post_<id>", async () => {
  jdRequests.length = 0;
  const body = `领券中心 ${POST_ACTIVE} 速冲`;
  const ssr = ssrStub({ [POST_ACTIVE]: renderDataHtml(`<a href="${SCLICK_JD}">网页链接</a>`) });
  const shop = shopThreeHopStub(ACTIVE_LANDING);
  const links = await convertAffiliateLinks(body, {
    postId: 667112,
    jd: { config: JD_CONFIG, transport: jdGatewayTransport },
    weiboPost: {
      fetchText: async (url, init) =>
        url === POST_ACTIVE ? ssr.fetchText(url, init) : shop.fetchText(url, init),
      fetchNoRedirect: shop.fetchNoRedirect,
    },
  });
  const converted = links.filter((l) => l.status === "converted" && l.rawUrl === POST_ACTIVE);
  assert.equal(converted.length, 1, JSON.stringify(links));
  assert.equal(converted[0].targetUrl, PROMO);
  assert.equal(converted[0].provider, "jd");
  assert.equal(
    links.some((l) => /union-click\.jd\.com\/jdc|sclick\/index|\/jda\?/.test(l.rawUrl)),
    false,
    "中间链绝不落库"
  );
  assert.ok(
    jdRequests.some((r) => r.includes("post_667112")),
    "归因位必须为 post_<id>"
  );
});

/* ---------------- 预算与去重 ---------------- */

test("预算/去重：每 permalink 最多 1 次 SSR + 4 个候选 + 2 次落地跳转，共享 deadline", async () => {
  const html = renderDataHtml(
    Array.from(
      { length: 8 },
      (_, i) =>
        `<a href="https://weibo.cn/sinaurl?u=${encodeURIComponent(`${TCN_ACTIVE}?i=${i}`)}">链接${i}</a>`
    ).join(" "),
    "3194506490",
    "RulMKfe1f"
  );
  const ssr = ssrStub({ [POST_ACTIVE]: html });
  let resolveCalls = 0;
  const r = await resolveWeiboPostCandidates([POST_ACTIVE, POST_ACTIVE], {
    fetchText: ssr.fetchText,
    resolve: async () => {
      resolveCalls += 1;
      return ACTIVE_LANDING;
    },
  });
  assert.equal(ssr.calls.length, 1, "重复 permalink 只 SSR 1 次");
  assert.equal(r.stats.permalinks, 1);
  assert.equal(r.stats.candidates, 4, "最多 4 个候选");
  assert.equal(resolveCalls, 2, "最多 2 次落地跳转");
  assert.equal(r.stats.active, 1, "同 active 落地去重只返回 1 行");

  const expired = await resolveWeiboPostCandidates([POST_ACTIVE], {
    deadline: Date.now() - 1,
    fetchText: ssr.fetchText,
  });
  assert.equal(expired.landings.size, 0);
  assert.equal(expired.stats.permalinks, 0);
});

/* ---------------- backfill --self-test 与静态契约 ---------------- */

test("scripts/weibo-post-backfill.mjs --self-test 全绿", () => {
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/weibo-post-backfill.mjs", "--self-test"],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000 }
  );
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stdout, /SELF-TEST OK/);
  const lines = res.stdout.trim().split(/\r?\n/);
  const jsonLines = lines.filter((l) => l.startsWith("{"));
  const summary = JSON.parse(jsonLines[0] ?? "{}");
  for (const field of [
    "failed_resolve",
    "failed_convert",
    "skip_sku",
    "skip_taobao",
    "skip_no_url",
    "skipped_already",
  ]) {
    assert.equal(typeof summary[field], "number", `摘要缺字段 ${field}`);
  }
  assert.equal(summary.cacheHits, 2, "按 bid 去重缓存命中");
});

test("静态契约：纯逻辑不 import db.ts、相对 import 显式 .ts、backfill 三件套与双清单仅追加", () => {
  const linkSrc = readSource("src/lib/weibo-post-link.ts");
  assert.doesNotMatch(linkSrc, /from\s+["'][^"']*db\.ts["']/, "顶层禁 import db.ts");
  for (const m of linkSrc.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
    assert.match(m[1], /\.ts$/, `相对 import 必须显式 .ts：${m[1]}`);
  }
  for (const name of ["isWeiboPostUrl", "extractWeiboPostLinks", "resolveWeiboPostCandidates"]) {
    assert.match(linkSrc, new RegExp(`export (?:async )?function ${name}\\b`));
  }

  const backfill = readSource("scripts/weibo-post-backfill.mjs");
  assert.match(backfill, /BUSY_MAX_RETRIES = 8/);
  assert.match(backfill, /BUSY_BASE_MS = 250/);
  assert.match(backfill, /readonly: !apply/);
  assert.match(backfill, /db\.transaction\(/);
  assert.match(backfill, /createFetchTransport\(\)/);
  assert.match(backfill, /subUnionId: `post_\$\{postId\}`/);
  assert.match(backfill, /--self-test/);
  assert.match(backfill, /INSERT INTO post_links/);
  assert.equal(
    (backfill.match(/INSERT INTO posts\b/g) ?? []).length,
    1,
    "仅 :memory: self-test 建表样本允许 INSERT INTO posts，主流程只写 post_links"
  );

  const pkg = JSON.parse(readSource("package.json"));
  for (const key of ["pretest", "test"]) {
    assert.match(pkg.scripts[key], /tests\/weibo-post-link\.test\.ts/, `${key} 缺新测试`);
  }
  assert.equal(pkg.scripts.test.includes("tests/affiliate.test.ts"), true, "既有测试入口不得删减");
});

/* ---------------- 评论路径禁用 weiboPost 与正文路径保留 ---------------- */

test("评论路径 convertAffiliateLinks opts 注入空 weiboPost resolver：permalink 零 SSR、零推广行", async () => {
  const commentSrc = readSource("src/lib/comment-link-store.ts");
  const callAt = commentSrc.indexOf("convertAffiliateLinks)(bodyParts.join");
  assert.ok(callAt >= 0, "评论路径应调用 convertAffiliateLinks");
  const optsBlock = commentSrc.slice(callAt, callAt + 1600);
  assert.match(optsBlock, /weiboPost:\s*\{/, "评论 opts 必须显式传入 weiboPost deps");
  assert.match(optsBlock, /fetchText:\s*async \(\) => \(\{ status: 0, text: "" \}\)/);
  assert.match(optsBlock, /fetchNoRedirect:\s*async \(\) => \(\{ status: 0 \}\)/);
  assert.match(optsBlock, /resolve:\s*async \(\) => null/);

  jdRequests.length = 0;
  const unexpected: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    unexpected.push("network");
    throw new Error("评论路径不得发起网络请求");
  }) as typeof fetch;
  try {
    const links = await convertAffiliateLinks(
      `${POST_ACTIVE}\nhttps://m.weibo.cn/detail/RulMKfe1f`,
      {
        postId: 667112,
        budgetMs: 500,
        jd: { config: JD_CONFIG, transport: jdGatewayTransport },
        weiboPost: {
          fetchText: async () => ({ status: 0, text: "" }),
          fetchNoRedirect: async () => ({ status: 0 }),
          resolve: async () => null,
        },
      }
    );
    assert.deepEqual(unexpected, [], "空 resolver 不得触发默认 SSR/短链网络实现");
    assert.equal(links.filter((l) => l.status === "converted").length, 0, "零推广行写入");
    assert.equal(jdRequests.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("普通 convertAffiliateLinks 仍保留微博 permalink 解析能力（正文路径不误关）", async () => {
  const affiliateSrc = readSource("src/lib/affiliate.ts");
  assert.match(affiliateSrc, /extractWeiboPostLinks\(body\)/);
  assert.match(affiliateSrc, /resolveWeiboPostCandidates\(postLinks/);

  jdRequests.length = 0;
  const ssr = ssrStub({ [POST_ACTIVE]: renderDataHtml(`<a href="${SCLICK_JD}">网页链接</a>`) });
  const shop = shopThreeHopStub(ACTIVE_LANDING);
  const links = await convertAffiliateLinks(`正文 ${POST_ACTIVE} 速冲`, {
    postId: 667113,
    jd: { config: JD_CONFIG, transport: jdGatewayTransport },
    weiboPost: {
      fetchText: async (url, init) =>
        url === POST_ACTIVE ? ssr.fetchText(url, init) : shop.fetchText(url, init),
      fetchNoRedirect: shop.fetchNoRedirect,
    },
  });
  assert.equal(ssr.calls.length, 1, "正文路径仍会对 permalink 发起 1 次 SSR");
  const converted = links.filter((l) => l.status === "converted" && l.rawUrl === POST_ACTIVE);
  assert.equal(converted.length, 1, JSON.stringify(links));
  assert.equal(converted[0].targetUrl, PROMO);
  assert.equal(converted[0].provider, "jd");
});

/* ---------------- 同帖重复 permalink 去重（(post_id, stripTrackingParams(raw_url))） ---------------- */

test("scripts/weibo-post-backfill.mjs --self-test：同帖重复 permalink/多 active 落地只插 1 行", () => {
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/weibo-post-backfill.mjs", "--self-test"],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000 }
  );
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(
    res.stdout,
    /PASS 同帖重复 permalink\/多 active 落地只插 1 行（保留首个 active 落地结果）/
  );
  assert.match(res.stdout, /SELF-TEST OK/);
});

test("静态契约：backfill 按 (post_id, stripTrackingParams(raw_url)) 去重，落库前保首条 active", () => {
  const backfill = readSource("scripts/weibo-post-backfill.mjs");
  assert.match(backfill, /const rawUrl = stripTrackingParams\(canonical\)/);
  assert.match(backfill, /const planKey = `\$\{post\.id\}\\0\$\{rawUrl\}`/);
  assert.ok(
    (backfill.match(/plannedKeys\.has\(planKey\)/g) ?? []).length >= 2,
    "plan 生成前与落地结果选出后均须按同帖同 permalink 去重"
  );
  assert.match(backfill, /plannedKeys\.add\(planKey\)/);
  assert.match(
    backfill,
    /stripTrackingParams\(plan\.rawUrl\)/,
    "事务落库前仍按归一化 raw_url 去重"
  );
  assert.match(backfill, /if \(inserted\.has\(key\)\) continue;/);
  assert.match(backfill, /readonly: !apply/);
  assert.match(backfill, /db\.transaction\(/);
});
