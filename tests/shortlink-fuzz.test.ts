/**
 * 随机正文模拟真实用户：上游短链先解回官方页，再转我方推广链的整条链路。
 *
 * 记录（固定不变量，便于复现）：
 * - 固定种子 SEED = 0x20261210（mulberry32）
 * - 生成组数 CASE_COUNT = 24
 * - 每组业务断言 ASSERTIONS_PER_CASE = 26（另有 1 条断言计数自检）
 * - 顶层用例数 = 24 组 + 1 个可复现性用例 = 25
 * - 全程零真实网络：gateway transport / resolveShortLink / assertPublic 全部注入
 */
import test from "node:test";
import assert from "node:assert/strict";

import { AFFILIATE_MAX_LINKS, convertAffiliateLinks } from "../src/lib/affiliate.ts";
import type { AffiliateDeps, AffiliateLink } from "../src/lib/affiliate.ts";
import { stripTrackingParams } from "../src/lib/jd-union.ts";
import type {
  JdUnionConfig,
  ResolveShortLink,
  Transport,
  TransportRequest,
} from "../src/lib/jd-union.ts";
import type { PddUnionConfig } from "../src/lib/pdd-union.ts";
import type { TbUnionConfig } from "../src/lib/tb-union.ts";
import {
  embeddedTargetOf,
  extractInboundUrls,
  isKnownShortenerUrl,
  isSourceRedirectUrl,
} from "../src/lib/inbound-links.ts";

const SEED = 0x20261210;
const CASE_COUNT = 24;
const ASSERTIONS_PER_CASE = 26;

/* ---------------- 公共夹具（与 tests/affiliate.test.ts 同风格） ---------------- */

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

const PDD_CONFIG: PddUnionConfig = {
  clientId: "pdd-client",
  clientSecret: "pdd-secret-NEVER-LOG",
  pid: "1234567_123456789",
  apiUrl: "https://gw-api.pinduoduo.com/api/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  timeoutMs: 1_000,
  qps: 100,
  cacheTtlMs: 1_000,
};

const TB_CONFIG: TbUnionConfig = {
  appKey: "tb-key",
  appSecret: "tb-secret-NEVER-LOG",
  adzoneId: "113700100001",
  session: "",
  apiUrl: "https://eco.taobao.com/router/rest",
  method: "taobao.tbk.dg.material.optional",
  itemParam: "item_url",
  itemValue: "url",
  timeoutMs: 1_000,
  qps: 100,
  cacheTtlMs: 1_000,
};

const noCache = <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn();
const allowAll = () => ({ ok: true, remaining: 100, retryAfter: 0 });

const AFFILIATE_ENV_KEYS = [
  "JD_UNION_ENABLED",
  "JD_UNION_APP_KEY",
  "JD_UNION_APP_SECRET",
  "JD_UNION_PID",
  "JD_UNION_SITE_ID",
  "JD_UNION_POSITION_ID",
  "JD_UNION_API_URL",
  "PDD_UNION_ENABLED",
  "PDD_UNION_CLIENT_ID",
  "PDD_UNION_CLIENT_SECRET",
  "PDD_UNION_PID",
  "PDD_UNION_API_URL",
  "TB_UNION_ENABLED",
  "TB_UNION_APP_KEY",
  "TB_UNION_APP_SECRET",
  "TB_UNION_ADZONE_ID",
  "TB_UNION_METHOD",
  "VIP_UNION_ENABLED",
  "VIP_UNION_PID",
];

async function withEnv<T>(vars: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of AFFILIATE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    return await fn();
  } finally {
    for (const key of AFFILIATE_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function recordingTransport(
  handler: (
    req: TransportRequest,
    attempt: number
  ) => Promise<{ status: number; text: string }> | { status: number; text: string }
) {
  const seen: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    seen.push(req);
    return handler(req, seen.length);
  };
  return { transport, seen };
}

/* ---------------- 固定种子 PRNG 与生成夹具 ---------------- */

type ProviderMode = "jd" | "tb" | "pdd";

type GeneratedCase = {
  index: number;
  mode: ProviderMode;
  body: string;
  sourceUrls: string[];
  extraUrls: string[];
  resolverMap: Map<string, string>;
  tokens: { known: string; cn3: string; ujd: string; sku: string };
  knownShortener: string;
  rootShortener: string;
  skuShortener: string;
  skuUrl: string;
  blacklistUrls: string[];
  nonOfficialUrls: string[];
  wrapper: string;
  wrapperTarget: string;
  ourClickUrl: string;
};

const MODES: readonly ProviderMode[] = ["jd", "tb", "pdd"];
const KNOWN_HOSTS = [
  "t.cn",
  "dwz.cn",
  "url.cn",
  "3.cn",
  "suo.im",
  "sourl.cn",
  "w.url.cn",
  "sub.w.url.cn",
];
const WRAPPER_KINDS = ["link", "go", "jump", "redirect", "jumpQuery"] as const;
const TOKEN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** mulberry32：同一 SEED 永远生成同一批正文 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomString(rand: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++)
    out += TOKEN_ALPHABET[Math.floor(rand() * TOKEN_ALPHABET.length)];
  return out;
}

function digits(rand: () => number, length: number): string {
  let out = String(1 + Math.floor(rand() * 9));
  for (let i = 1; i < length; i++) out += String(Math.floor(rand() * 10));
  return out;
}

function shuffle<T>(rand: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

function generateCases(): GeneratedCase[] {
  const rand = mulberry32(SEED);
  const cases: GeneratedCase[] = [];

  for (let index = 0; index < CASE_COUNT; index++) {
    const tag = `F${String(index).padStart(2, "0")}`;
    const mode = MODES[index % MODES.length];
    const host = KNOWN_HOSTS[index % KNOWN_HOSTS.length];
    const roleToken = (role: string, length: number) => {
      const prefix = `${tag}${role}`;
      return prefix + randomString(rand, Math.max(0, length - prefix.length));
    };

    const tokenKnown = roleToken("A", 7);
    const tokenCn3 = roleToken("B", 7);
    const tokenUjd = roleToken("U", 7);
    const tokenSku = roleToken("K", 7);
    const tokenNonOfficial = roleToken("D", 7);
    const tokenBitly = roleToken("X", 6);
    const tokenTinyurl = roleToken("Y", 6);
    const tokenRandom = roleToken("Z", 6);

    const knownShortener = `https://${host}/${tokenKnown}`;
    const knownShortenerDup = `https://${host}/${tokenKnown}?utm_source=fuzz${index}`;
    const rootShortener = "https://t.cn/";
    const cn3 = `https://3.cn/${tokenCn3}`;
    const ujd = `https://u.jd.com/${tokenUjd}`;
    const bitly = `https://bit.ly/${tokenBitly}`;
    const tinyurl = `https://tinyurl.com/${tokenTinyurl}`;
    const randomShort = `https://sh0rt.example/${tokenRandom}`;

    // 正文固定 8 条 URL 字面量：extractInboundUrls 的 AFFILIATE_MAX_LINKS 正好覆盖。
    const tbUpstream = `https://s.click.taobao.com/t?e=${tokenBitly}&union_lens=${index}`;
    const tbMaterial = `https://uland.taobao.com/coupon/edetail?itemId=${digits(rand, 12)}&e=${tokenKnown}`;
    const fragments = [
      `好价 ${knownShortener}@小明，速冲`,
      `备用 ${knownShortenerDup}. 别错过`,
      `另有 ${cn3}。手慢无`,
      `围观 ${bitly}？`,
      `官网 ${rootShortener}（首页不算短链）`,
      `京粉 ${ujd} 直达`,
      `领券 ${tbUpstream}，领完再拍`,
      `TB_MATERIAL ${tbMaterial}；看详情`,
    ];
    const body = shuffle(rand, fragments).join(" ");

    const jingfen = `https://jingfen.jd.com/detail/${digits(rand, 12)}.html`;
    const sku = `https://item.jd.com/${digits(rand, 12)}.html`;
    const pro = `https://pro${index % 2 === 0 ? "" : ".m"}.jd.com/mall/active/Act${tag}Pro/index.html`;
    const mTb = `https://m.tb.cn/h.${tokenTinyurl}`;
    const itemTb = `https://item.taobao.com/item.htm?id=${digits(rand, 12)}`;
    const pddGoods = `https://mobile.yangkeduo.com/goods.html?goods_id=${digits(rand, 12)}`;
    const pddUpstream = `https://p.pinduoduo.com/${tokenRandom}`;
    const weibo = `https://weibo.com/${tag}/x`;
    const aggregator = `https://www.cjx8.com/post/${digits(rand, 6)}`;
    const sourceUrl = `https://www.cjx8.com/post/${index + 100}`;
    const nonOfficialShort = `https://suo.im/${tokenNonOfficial}`;
    const nonOfficialTarget = index % 2 === 0 ? weibo : aggregator;

    const targetForMode = (role: string): string => {
      if (mode === "jd") return `https://pro.jd.com/mall/active/Act${tag}${role}/index.html`;
      if (mode === "tb") return `https://item.taobao.com/item.htm?id=${digits(rand, 12)}`;
      return `https://mobile.yangkeduo.com/goods.html?goods_id=${digits(rand, 12)}&goods_sign=SIGNFUZZ${tag}`;
    };
    const targetKnown = targetForMode("In");
    const targetCn3 = targetForMode("Cn");
    const targetUjd = `https://pro.m.jd.com/mall/active/Act${tag}Ujd/index.html`;
    const skuUrl = `https://item.jd.com/${digits(rand, 12)}.html`;
    const wrapperTarget = targetForMode("Wrap");

    const resolverMap = new Map<string, string>([
      [tokenKnown, targetKnown],
      [tokenCn3, targetCn3],
      [tokenUjd, targetUjd],
      [tokenSku, skuUrl],
      [tokenNonOfficial, nonOfficialTarget],
    ]);

    const wrapperKind = WRAPPER_KINDS[index % WRAPPER_KINDS.length];
    const numericPath = String(200 + index);
    const wrapper =
      wrapperKind === "jumpQuery"
        ? `https://www.cjx8.com/jump?u=${encodeURIComponent(wrapperTarget)}`
        : `https://www.cjx8.com/${wrapperKind}/${numericPath}${
            wrapperKind === "go" ? "/" : ""
          }?url=${encodeURIComponent(wrapperTarget)}`;

    const ourClickUrl =
      mode === "jd"
        ? "https://union.click.jd.com/ours"
        : mode === "tb"
          ? "https://click.taobao.com/ours"
          : "https://mobile.yangkeduo.com/ours";

    cases.push({
      index,
      mode,
      body,
      sourceUrls: [sourceUrl],
      extraUrls: [
        jingfen,
        sku,
        pro,
        mTb,
        itemTb,
        pddGoods,
        pddUpstream,
        weibo,
        aggregator,
        nonOfficialShort,
        tinyurl,
        randomShort,
        wrapper,
      ],
      resolverMap,
      tokens: { known: tokenKnown, cn3: tokenCn3, ujd: tokenUjd, sku: tokenSku },
      knownShortener,
      rootShortener,
      skuShortener: `https://dwz.cn/${tokenSku}`,
      skuUrl,
      blacklistUrls: [bitly, tinyurl, randomShort],
      nonOfficialUrls: [weibo, aggregator, nonOfficialShort, nonOfficialTarget],
      wrapper,
      wrapperTarget,
      ourClickUrl,
    });
  }
  return cases;
}

/* ---------------- 断言计数与辅助判定 ---------------- */

type CheckState = { count: number };

function check(state: CheckState, condition: unknown, message: string): void {
  state.count++;
  assert.ok(condition, message);
}

function checkEqual(state: CheckState, actual: unknown, expected: unknown, message: string): void {
  state.count++;
  assert.equal(actual, expected, message);
}

const UPSTREAM_TARGET_HOSTS = [
  "u.jd.com",
  "3.cn",
  "tb.cn",
  "s.click.taobao.com",
  "uland.taobao.com",
  "p.pinduoduo.com",
];

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isUpstreamTarget(raw: string | undefined): boolean {
  if (!raw) return false;
  const host = hostOf(raw);
  return UPSTREAM_TARGET_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function pathToken(raw: string): string {
  try {
    const url = new URL(raw);
    return decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "");
  } catch {
    return "";
  }
}

function providerOptions(
  mode: ProviderMode,
  transport: Transport
): Pick<AffiliateDeps, "jd" | "pdd" | "tb"> {
  const shared = { transport, cached: noCache, rateLimit: allowAll, assertPublic: async () => {} };
  if (mode === "jd") {
    return {
      jd: { ...shared, config: JD_CONFIG },
      pdd: { config: null },
      tb: { config: null },
    };
  }
  if (mode === "tb") {
    return {
      jd: { config: null },
      pdd: { config: null },
      tb: { ...shared, config: TB_CONFIG },
    };
  }
  return {
    jd: { config: null },
    pdd: { ...shared, config: PDD_CONFIG },
    tb: { config: null },
  };
}

function gatewayResponse(req: TransportRequest, mode: ProviderMode, ourClickUrl: string) {
  if (mode === "jd") {
    return {
      status: 200,
      text: JSON.stringify({
        jd_union_open_promotion_common_get_response: {
          result: JSON.stringify({
            code: "200",
            data: { clickURL: ourClickUrl },
          }),
        },
      }),
    };
  }
  if (mode === "tb") {
    return {
      status: 200,
      text: JSON.stringify({
        tbk_dg_material_optional_response: {
          result_list: { map_data: [{ click_url: ourClickUrl }] },
        },
      }),
    };
  }
  const type = new URLSearchParams(req.body).get("type");
  return {
    status: 200,
    text:
      type === PDD_CONFIG.methodDetail
        ? JSON.stringify({
            goods_detail_response: { goods_details: [{ goods_sign: "SIGNFUZZ123" }] },
          })
        : JSON.stringify({
            goods_promotion_url_generate_response: {
              goods_promotion_url_list: [{ mobile_url: ourClickUrl }],
            },
          }),
  };
}

function resolverFor(spec: GeneratedCase, calls: string[]): ResolveShortLink {
  return async (raw: string) => {
    calls.push(String(raw));
    const finalUrl = spec.resolverMap.get(pathToken(String(raw)));
    return finalUrl ? { finalUrl } : null;
  };
}

/* ---------------- 固定种子正文：每组 26 条断言 ---------------- */

const CASES = generateCases();

for (const spec of CASES) {
  test(`随机正文 #${spec.index + 1}（${spec.mode}）：短链解回官方页后转我方链`, async () => {
    const tally: CheckState = { count: 0 };

    // 4 条纯函数断言：白名单后缀匹配、根路径不算、同源中转页、无网络解包。
    check(tally, isKnownShortenerUrl(spec.knownShortener), "已知短链域后缀匹配应命中");
    check(tally, !isKnownShortenerUrl(spec.rootShortener), "根路径不是短链");
    check(
      tally,
      isSourceRedirectUrl(spec.wrapper, new Set(spec.sourceUrls.map((url) => new URL(url).origin))),
      "来源站同源中转页应命中"
    );
    checkEqual(tally, embeddedTargetOf(spec.wrapper), spec.wrapperTarget, "wrapper 无网络解包");

    // 12 条主链路断言：上限 / 转化 / 解回落地页绑定 / 上游归因 / 归一化去重 / 丢弃项 / 门控。
    const gateway = recordingTransport((req) => gatewayResponse(req, spec.mode, spec.ourClickUrl));
    const resolverCalls: string[] = [];
    const results: AffiliateLink[] = await convertAffiliateLinks(spec.body, {
      postId: 100 + spec.index,
      ...providerOptions(spec.mode, gateway.transport),
      sourceUrls: spec.sourceUrls,
      extraUrls: spec.extraUrls,
      transport: gateway.transport,
      resolveShortLink: resolverFor(spec, resolverCalls),
    });
    const converted = results.filter((link) => link.status === "converted");
    const keys = results.map((link) => stripTrackingParams(link.rawUrl));

    check(tally, results.length <= AFFILIATE_MAX_LINKS, `输出 ${results.length} 条不得超过 8`);
    check(tally, converted.length > 0, "至少一条解回官方页后成功转链");
    check(
      tally,
      results.every((link) => !isUpstreamTarget(link.targetUrl)),
      "任何 targetUrl 都不能是上游归因链"
    );
    check(
      tally,
      converted.some((link) => link.targetUrl === spec.ourClickUrl),
      "至少一条 target 是我方 clickURL"
    );
    check(
      tally,
      results.some((link) => link.rawUrl === spec.resolverMap.get(spec.tokens.known)),
      "resolver 解回的官方落地页必须作为转链输入出现在结果中"
    );
    check(tally, new Set(keys).size === keys.length, "归一化去重后不能有重复行");
    check(
      tally,
      results.every((link) => !spec.blacklistUrls.includes(link.rawUrl)),
      "非白名单短链域不产生转链候选"
    );
    check(
      tally,
      results.every((link) => !spec.nonOfficialUrls.includes(link.rawUrl)),
      "非官方落地页不产生转链候选"
    );
    check(
      tally,
      resolverCalls.includes(spec.knownShortener) ||
        resolverCalls.some((url) => pathToken(url) === spec.tokens.known),
      "resolver 必须收到原始已知短链"
    );
    check(
      tally,
      !resolverCalls.some((url) => url === spec.rootShortener || spec.blacklistUrls.includes(url)),
      "根路径与非白名单短链不得进入 resolver"
    );
    check(tally, gateway.seen.length > 0, "转链成功必须走我方注入的网关");
    check(
      tally,
      resolverCalls.length <= AFFILIATE_MAX_LINKS,
      `resolver 调用 ${resolverCalls.length} 次不得超过 8`
    );

    // 6 条主站 SKU 降级断言：extraUrls 里的短链解回 SKU 后 sceneId=1 必降级、零网关。
    const skuGateway = recordingTransport(() => ({ status: 200, text: "{}" }));
    const skuResolverCalls: string[] = [];
    const skuResults: AffiliateLink[] = await convertAffiliateLinks("", {
      postId: 200 + spec.index,
      extraUrls: [spec.skuShortener],
      ...providerOptions("jd", skuGateway.transport),
      transport: skuGateway.transport,
      resolveShortLink: resolverFor(spec, skuResolverCalls),
    });
    checkEqual(tally, skuResults.length, 1, "SKU 降级场景只应产出一行");
    checkEqual(tally, skuResults[0]?.rawUrl, spec.skuUrl, "解回的应是主站数字 SKU");
    checkEqual(tally, skuResults[0]?.status, "unresolved", "主站 SKU 不得直接转链");
    checkEqual(tally, skuResults[0]?.reason, "scene2_required", "降级原因必须是 scene2_required");
    checkEqual(tally, skuResults[0]?.targetUrl, undefined, "降级行不得带 targetUrl");
    checkEqual(tally, skuGateway.seen.length, 0, "sceneId=1 下主站 SKU 零网关调用");
    check(tally, skuResolverCalls.includes(spec.skuShortener), "SKU 场景 resolver 应收到短链");

    // 3 条零请求门控断言：三家全未配置时短链也不解析。
    const offGateway = recordingTransport(() => ({ status: 200, text: "{}" }));
    let offResolverCalls = 0;
    const offResults = await withEnv({}, () =>
      convertAffiliateLinks(spec.body, {
        postId: 300 + spec.index,
        sourceUrls: spec.sourceUrls,
        extraUrls: spec.extraUrls,
        transport: offGateway.transport,
        resolveShortLink: async () => {
          offResolverCalls++;
          return null;
        },
        jd: { config: null },
        pdd: { config: null },
        tb: { config: null },
      })
    );
    checkEqual(tally, offResults.length, 0, "三家未配置时零结果");
    checkEqual(tally, offResolverCalls, 0, "三家未配置时 resolver 调用为 0");
    checkEqual(tally, offGateway.seen.length, 0, "三家未配置时零网关请求");

    assert.equal(tally.count, ASSERTIONS_PER_CASE, `每组应有 ${ASSERTIONS_PER_CASE} 条断言`);
    // 顺带锁定：正文 URL 抽取上限与 resolver 硬上限同值（不额外计入每组断言数）。
    assert.ok(
      extractInboundUrls(spec.body).length <= AFFILIATE_MAX_LINKS,
      "正文抽取条数不得超过统一上限"
    );
  });
}

/* ---------------- 可复现性用例 ---------------- */

test("固定种子可复现：seed=0x20261210，24 组，每组 26 条断言，总计 25 个用例", () => {
  assert.deepEqual(generateCases(), CASES, "同一 SEED 必须生成完全一致的正文与映射");
  assert.equal(SEED, 0x20261210);
  assert.equal(CASES.length, 24);
  assert.equal(ASSERTIONS_PER_CASE, 26);
  assert.equal(CASES.length + 1, 25, "24 组用例 + 1 个可复现性用例");
  assert.equal(new Set(CASES.map((item) => item.index)).size, CASES.length, "组号唯一");
});
