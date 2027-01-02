import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  buildPromotionParams,
  canPromoteInScene,
  convertJdShortLinks,
  deepAssertPublic,
  extractJdMaterialId,
  isJdShortLink,
  isUpstreamAffiliateUrl,
  parseJdShortLinks,
  readJdUnionConfig,
  shouldProbe,
  signParams,
  stripTrackingParams,
} from "../src/lib/jd-union.ts";
import type {
  Deps,
  JdUnionConfig,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../src/lib/jd-union.ts";
import { renderContent } from "../src/lib/html.ts";
import { extractJdGatewayResult, stripShopMention } from "../src/lib/jd-union-pure.ts";

const CONFIG: JdUnionConfig = {
  appKey: "test-app-key",
  appSecret: "test-app-secret-NEVER-LOG",
  pid: "1234567",
  siteId: "7654321",
  positionId: "99887766",
  apiUrl: "https://api.jd.com/routerjson",
  sceneId: "1",
  timeoutMs: 1_000,
  maxRetries: 1,
  qps: 100,
  cacheTtlMs: 1_000,
};

/**
 * sceneId=2 仅用于测试「权限开通后的主站 SKU 转换路径」，生产当前仍是 sceneId=1。
 * 断言网关请求 / 缓存 key / converted 的用例必须显式用它；默认 CONFIG 保持 sceneId=1，
 * 以覆盖「生产当前配置下主站 SKU 直接降级」的 skip 分支。
 */
const CONFIG_SCENE2: JdUnionConfig = { ...CONFIG, sceneId: "2" };

const ALL_ENV: Record<string, string> = {
  JD_UNION_ENABLED: "1",
  JD_UNION_APP_KEY: "k",
  JD_UNION_APP_SECRET: "s",
  JD_UNION_PID: "1234567",
  JD_UNION_SITE_ID: "1",
  JD_UNION_POSITION_ID: "2",
  JD_UNION_API_URL: "https://api.jd.com/routerjson",
};

const JD_ENV_KEYS = [
  ...Object.keys(ALL_ENV),
  "JD_UNION_TIMEOUT_MS",
  "JD_UNION_MAX_RETRIES",
  "JD_UNION_QPS",
  "JD_UNION_CACHE_TTL_MS",
];

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => void | Promise<void>
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of JD_ENV_KEYS) saved.set(key, process.env[key]);
  for (const key of JD_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const key of JD_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// 缓存 / 限流全部注入，避免污染 globalThis 上的跨用例状态
const noCache = <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn();

function baseDeps(overrides: Deps = {}): Deps {
  return {
    config: CONFIG,
    assertPublic: async () => {},
    cached: noCache,
    rateLimit: () => ({ ok: true, remaining: 100, retryAfter: 0 }),
    now: () => 1_700_000_000_000,
    ...overrides,
  };
}

/**
 * 2026-12-12 新增的 sceneId=1 原链直传分支会先打网关。以下存量用例要隔离的是
 * resolver / isAllowed / 恶意输入本身，用「本地限流始终拒绝」让原链分支在发请求前
 * 静默回退，从而保持原有断言（尤其是 transport 0 次）逐字不变。
 */
const RAW_DIRECT_BLOCKED: Pick<Deps, "rateLimit"> = {
  rateLimit: () => ({ ok: false, remaining: 0, retryAfter: 1 }),
};

function makeTransport(
  handler: (
    req: TransportRequest,
    attempt: number
  ) => TransportResponse | Promise<TransportResponse>
) {
  const seen: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    seen.push(req);
    return handler(req, seen.length);
  };
  return { transport, seen };
}

function clickResponse(clickURL: string): string {
  return JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      code: "0",
      result: JSON.stringify({ code: "200", data: { clickURL } }),
    },
  });
}

const FINAL_URL = "https://item.jd.com/12345678.html";
const resolver = async () => ({ finalUrl: FINAL_URL });

/* 1 七位 token */
test("短链解析：7 位 token 原样接受并规范化，丢 query/fragment", () => {
  const hits = parseJdShortLinks("京东好价 https://u.jd.com/e6TwUtB 速冲");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.token, "e6TwUtB");
  assert.equal(hits[0]?.rawUrl, "https://u.jd.com/e6TwUtB");
  assert.equal(hits[0]?.supported, true);
  assert.deepEqual(
    parseJdShortLinks("u.jd.com/e6TwUtB?utm_source=x#frag").map((h) => h.rawUrl),
    ["https://u.jd.com/e6TwUtB"]
  );
});

/* 2 价格粘连 */
test("短链解析：7 位 token 粘连纯数字价格尾巴只取前 7 位", () => {
  assert.equal(parseJdShortLinks("https://u.jd.com/e6TwUtB29.95 到手价")[0]?.token, "e6TwUtB");
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/e6TwUtB9"), []);
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/e6TwUtB999"), []);
  assert.equal(
    parseJdShortLinks("https://u.jd.com/e6TwUtB29.95")[0]?.rawUrl,
    "https://u.jd.com/e6TwUtB"
  );
});

/* 3 8 位以上 base62 拒绝而非截断 */
test("短链解析：8 位以上 base62 整条拒绝，绝不截成 7 位", () => {
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/abcdefgh"), []);
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/AbCdEfGhIjK"), []);
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/e6TwUtB12345"), []);
  assert.equal(parseJdShortLinks("https://u.jd.com/abcdefgh")[0]?.token ?? null, null);
});

/* 4 中文标点 / 换行边界 */
test("短链解析：中文标点与换行边界不粘连、不抛错", () => {
  const hits = parseJdShortLinks(
    "京东，https://u.jd.com/aaaaaaa，速冲！\n第二档 https://u.jd.com/bbbbbbb。"
  );
  assert.deepEqual(
    hits.map((h) => h.token),
    ["aaaaaaa", "bbbbbbb"]
  );
});

/* 5 多条去重保序 + 8 条上限 */
test("短链解析：多条 Set 去重保序，单帖上限 8 条", () => {
  const tokens = [
    "aaaaaaa",
    "bbbbbbb",
    "ccccccc",
    "ddddddd",
    "eeeeeee",
    "fffffff",
    "ggggggg",
    "hhhhhhh",
    "iiiiiii",
    "jjjjjjj",
  ];
  const content = [...tokens, "aaaaaaa"].map((t) => `https://u.jd.com/${t}`).join(" ");
  const hits = parseJdShortLinks(content);
  assert.equal(hits.length, 8);
  assert.deepEqual(
    hits.map((h) => h.token),
    tokens.slice(0, 8)
  );
});

/* 6 3.cn / 非 jd 域 unsupported */
test("短链解析：3.cn 标 unsupported、嵌入其他域的 u.jd.com 子串不猜 token", () => {
  const hits = parseJdShortLinks("https://3.cn/AbC123xyz 与 https://u.jd.com/ccccccc");
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.supported, false);
  assert.equal(hits[0]?.token, null);
  assert.equal(hits[0]?.rawUrl, "https://3.cn/AbC123xyz");
  assert.equal(hits[1]?.supported, true);
  assert.deepEqual(parseJdShortLinks("https://evil.example.com/u.jd.com/ccccccc"), []);
  assert.deepEqual(parseJdShortLinks("https://notu.jd.com/ccccccc"), []);
});

test("parseJdShortLinks：京粉 detail/<数字>.html 作为 sceneId=1 可转输入", () => {
  const raw = "https://jingfen.jd.com/detail/123456789.html";
  assert.deepEqual(parseJdShortLinks(`好价 ${raw} 下单`), [
    { rawUrl: raw, token: null, supported: true },
  ]);
  assert.deepEqual(parseJdShortLinks("https://jingfen.jd.com/item/abc"), []);
});

test("parseJdShortLinks：加密京粉 detail ID 作为 sceneId=1 可转输入", () => {
  const raw =
    "https://jingfen.jd.com/detail/SF4M9YtSAn1RYPmzxekrRYPmzxekr4_327oyiy9QuKUG6rsil.html";
  assert.deepEqual(parseJdShortLinks(`好价 ${raw} 下单`), [
    { rawUrl: raw, token: null, supported: true },
  ]);
  assert.deepEqual(parseJdShortLinks("https://jingfen.jd.com/detail/abc.html"), []);
  assert.deepEqual(parseJdShortLinks("https://jingfen.jd.com/item/abc"), []);
  assert.deepEqual(extractJdMaterialId(raw), {
    type: "jingfen",
    materialId: raw,
  });
  assert.equal(extractJdMaterialId("https://jingfen.jd.com/detail/abc.html"), null);
  assert.equal(extractJdMaterialId("https://jingfen.jd.com/item/abc"), null);
});

test("短链解析：前 8 条不可转链时，第 9 条商品直链不被饿死", () => {
  const unsupported = Array.from({ length: 8 }, (_, i) => `https://3.cn/aaa000${i + 1}`);
  const sku = "https://item.jd.com/100207553379.html";
  const hits = parseJdShortLinks(`${unsupported.join(" ")} ${sku}`);
  assert.equal(hits.length, 8);
  assert.equal(hits.filter((hit) => hit.supported).length, 1);
  assert.ok(hits.some((hit) => hit.rawUrl === sku && hit.supported));
});

test("短链解析：选中结果仍按正文出现顺序返回，同优先级不重排", () => {
  const first = "https://u.jd.com/aaaaaaa";
  const middle = "https://3.cn/aaa0001";
  const last = "https://u.jd.com/bbbbbbb";
  assert.deepEqual(
    parseJdShortLinks(`${first} ${middle} ${last}`).map((hit) => hit.rawUrl),
    [first, middle, last]
  );
});

/* 7 ID 提取覆盖 SKU / 活动 / 风控 / 加密券 / 外网 */
test("落地页 ID 提取：SKU / 活动 / 风控 / 加密券 / 外网", () => {
  assert.deepEqual(extractJdMaterialId(FINAL_URL), {
    type: "sku",
    materialId: FINAL_URL,
  });
  assert.equal(extractJdMaterialId("https://item.m.jd.com/1234567.html?utm_source=x")?.type, "sku");
  assert.equal(
    extractJdMaterialId("https://pro.jd.com/mall/active/AbC_123/index.html")?.type,
    "activity"
  );
  assert.equal(
    extractJdMaterialId("https://pro.m.jd.com/mall/active/zzzzzz9999/")?.type,
    "activity"
  );
  assert.equal(extractJdMaterialId("https://cfe.m.jd.com/risk_handler/0312"), null);
  assert.deepEqual(extractJdMaterialId("https://jingfen.jd.com/detail/123456789.html?x=1"), {
    type: "jingfen",
    materialId: "https://jingfen.jd.com/detail/123456789.html?x=1",
  });
  assert.equal(extractJdMaterialId("https://jingfen.jd.com/detail/abc.html"), null);
  assert.equal(extractJdMaterialId("https://jingfen.jd.com/item/abc"), null);
  assert.equal(extractJdMaterialId("https://evil.example.com/12345678.html"), null);
  assert.equal(extractJdMaterialId("https://u.jd.com/e6TwUtB"), null);
  assert.equal(extractJdMaterialId("javascript:alert(1)"), null);
  assert.equal(extractJdMaterialId("https://user:pass@item.jd.com/12345678.html"), null);
});

/* 8 signParams 确定性、参数顺序无关、输出不含 secret */
test("签名：确定性、参数顺序无关、大写 MD5、不含密钥", () => {
  const a = { app_key: "k", timestamp: "2026-01-01 00:00:00", v: "2.0" };
  const b = { v: "2.0", app_key: "k", timestamp: "2026-01-01 00:00:00" };
  const secret = "super-secret-value";
  const s1 = signParams(a, secret);
  assert.equal(s1, signParams(b, secret));
  assert.equal(s1.length, 32);
  assert.equal(s1, s1.toUpperCase());
  assert.ok(!s1.includes(secret));
  const expected = crypto
    .createHash("md5")
    .update(`${secret}app_keyktimestamp2026-01-01 00:00:00v2.0${secret}`)
    .digest("hex")
    .toUpperCase();
  assert.equal(s1, expected);
  assert.notEqual(signParams(a, "another-secret"), s1);
});

/* 9 无凭据 disabled 且 transport 调用 0 次 */
test("降级：无凭据立即 disabled，transport 调用 0 次（显式断言）", async () => {
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));

  const disabled = await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({ config: null, transport })
  );
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0]?.status, "disabled");
  assert.equal(disabled[0]?.targetUrl, undefined);

  await withEnv({}, async () => {
    const fromEnv = await convertJdShortLinks("https://u.jd.com/aaaaaaa", { transport });
    assert.equal(fromEnv[0]?.status, "disabled");
  });

  assert.equal(seen.length, 0, "无凭据时 transport 必须被调用 0 次");
});

/* 10 缺 PID disabled */
test("配置：未启用 / 缺 PID / 非 https API_URL 时 readJdUnionConfig 为 null", async () => {
  await withEnv({}, () => assert.equal(readJdUnionConfig(), null));
  await withEnv({ ...ALL_ENV, JD_UNION_PID: undefined }, () =>
    assert.equal(readJdUnionConfig(), null, "缺 PID 必须禁用")
  );
  await withEnv({ ...ALL_ENV, JD_UNION_ENABLED: "0" }, () =>
    assert.equal(readJdUnionConfig(), null)
  );
  await withEnv({ ...ALL_ENV, JD_UNION_API_URL: "http://api.jd.com/routerjson" }, () =>
    assert.equal(readJdUnionConfig(), null)
  );
  await withEnv({ ...ALL_ENV, JD_UNION_API_URL: "https://user:pw@api.jd.com/routerjson" }, () =>
    assert.equal(readJdUnionConfig(), null)
  );
  await withEnv(ALL_ENV, () => {
    const cfg = readJdUnionConfig();
    assert.ok(cfg);
    assert.equal(cfg?.pid, "1234567");
    assert.equal(cfg?.timeoutMs, 3_000);
    assert.equal(cfg?.maxRetries, 1);
  });
});

/* 11 超时 / 500 / 无 clickURL → failed 无 targetUrl */
test("降级：超时、5xx、无 clickURL 均 failed 且不返回 targetUrl；5xx 只重试 1 次", async () => {
  const content = "https://u.jd.com/aaaaaaa";

  const timeout = makeTransport(() => {
    throw new Error("abort/timeout");
  });
  const r1 = await convertJdShortLinks(
    content,
    baseDeps({ config: CONFIG_SCENE2, transport: timeout.transport, resolveShortLink: resolver })
  );
  assert.equal(r1[0]?.status, "failed");
  assert.equal(r1[0]?.targetUrl, undefined);
  assert.equal(timeout.seen.length, 2, "网络错误只重试 1 次");

  const serverError = makeTransport(() => ({ status: 503, text: "" }));
  const r2 = await convertJdShortLinks(
    content,
    baseDeps({
      config: CONFIG_SCENE2,
      transport: serverError.transport,
      resolveShortLink: resolver,
    })
  );
  assert.equal(r2[0]?.status, "failed");
  assert.equal(r2[0]?.targetUrl, undefined);
  assert.equal(serverError.seen.length, 2, "5xx 只重试 1 次");

  const noClick = makeTransport(() => ({ status: 200, text: '{"code":"0"}' }));
  const r3 = await convertJdShortLinks(
    content,
    baseDeps({ config: CONFIG_SCENE2, transport: noClick.transport, resolveShortLink: resolver })
  );
  assert.equal(r3[0]?.status, "failed");
  assert.equal(r3[0]?.targetUrl, undefined);

  const notFound = makeTransport(() => ({ status: 404, text: "" }));
  const r4 = await convertJdShortLinks(
    content,
    baseDeps({ config: CONFIG_SCENE2, transport: notFound.transport, resolveShortLink: resolver })
  );
  assert.equal(r4[0]?.status, "failed");
  assert.equal(notFound.seen.length, 1, "4xx 不重试");
});

/* 12 clickURL 恶意输入一律拒绝 */
test("白名单：evil.com / 169.254.169.254 / 上游 utm 残留 / userinfo / http 一律拒绝", async () => {
  const cases = [
    "https://evil.example.com/x",
    "https://169.254.169.254/latest/meta-data",
    "https://item.jd.com/12345678.html?utm_campaign=upstream",
    "https://item.jd.com/12345678.html?utm_medium=jingfen",
    "https://u.jd.com/e6TwUtB",
    "http://item.jd.com/12345678.html",
    "https://user:pass@item.jd.com/12345678.html",
    "javascript:alert(1)",
  ];
  for (const clickURL of cases) {
    const { transport } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
    const results = await convertJdShortLinks(
      "https://u.jd.com/aaaaaaa",
      baseDeps({ config: CONFIG_SCENE2, transport, resolveShortLink: resolver })
    );
    assert.equal(results[0]?.status, "failed", `应拒绝：${clickURL}`);
    assert.equal(results[0]?.targetUrl, undefined, `不得返回 targetUrl：${clickURL}`);
  }
});

/* 13 isUpstreamAffiliateUrl 正反例 */
test("isUpstreamAffiliateUrl：上游短链/京粉/utm 残留命中，官方 clickURL 不命中", () => {
  for (const url of [
    "https://u.jd.com/e6TwUtB",
    "https://3.cn/AbC123",
    "https://jingfen.jd.com/item/abc",
    "https://item.jd.com/12345678.html?utm_campaign=upstream",
    "https://item.jd.com/12345678.html?utm_medium=jingfen",
    "https://item.jd.com/12345678.html?UTM_CAMPAIGN=x",
  ]) {
    assert.equal(isUpstreamAffiliateUrl(url), true, `应命中：${url}`);
  }
  for (const url of [
    "https://item.jd.com/12345678.html",
    "https://union.click.jd.com/abc",
    "https://www.jd.com/",
    "https://item.jd.com/12345678.html?utm_source=weibo",
    "not a url",
  ]) {
    assert.equal(isUpstreamAffiliateUrl(url), false, `不应命中：${url}`);
  }
});

/* 14 shouldProbe 跳过短链 */
test("shouldProbe：跳过 u.jd.com / 3.cn / 未转链链接，普通 https 放行", () => {
  for (const url of [
    "https://u.jd.com/e6TwUtB",
    "https://3.cn/abc",
    "https://item.jd.com/1.html?utm_campaign=x",
    "javascript:alert(1)",
    "https://u:p@item.jd.com/1.html",
    "",
  ]) {
    assert.equal(shouldProbe(url), false, `应跳过：${url}`);
  }
  assert.equal(shouldProbe(FINAL_URL), true);
  assert.equal(shouldProbe("https://union.click.jd.com/abc"), true);
  // cjx8 已投诉详情页请求：人工「检测失效链接」也不得再探活它
  assert.equal(shouldProbe("https://cjx8.com/post/2187903"), false);
  assert.equal(shouldProbe("https://www.cjx8.com/post/2187903"), false);
});

/* 16 恶意输入：100KB 正文 / javascript: / userinfo / Unicode 混淆 / 超长切片 */
test("恶意输入：100KB 正文、javascript:、userinfo、Unicode 混淆均不抛错且不发请求", async () => {
  const big =
    "https://u.jd.com/aaaaaaa " +
    "京".repeat(50_000) +
    " javascript:alert(1) 𝕦．ｊｄ．ｃｏｍ/ａｂｃｄｅｆｇ https://user:pass@u.jd.com/bbbbbbb";

  assert.doesNotThrow(() => parseJdShortLinks(big));
  const hits = parseJdShortLinks(big);
  assert.equal(hits.length, 1);
  assert.ok(hits.length <= 8);
  assert.deepEqual(parseJdShortLinks("x".repeat(20_001) + "https://u.jd.com/bbbbbbb"), []);

  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  const results = await convertJdShortLinks(big, baseDeps({ transport, ...RAW_DIRECT_BLOCKED }));
  assert.ok(Array.isArray(results));
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(seen.length, 0, "恶意输入不产生任何对外请求");
});

/* 附加：默认 resolver 为 no-op → unresolved */
test("降级：默认 resolveShortLink 为 no-op → unresolved，transport 0 次", async () => {
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  const results = await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({ transport, ...RAW_DIRECT_BLOCKED })
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0);
});

/* 附加：注入 resolver 的 finalUrl 必须先过 isAllowedUrl */
test("注入 resolver：finalUrl 不过 isAllowedUrl 时 failed 且 transport 0 次", async () => {
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  const results = await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({
      transport,
      ...RAW_DIRECT_BLOCKED,
      resolveShortLink: async () => ({ finalUrl: "https://evil.example.com/12345678.html" }),
    })
  );
  assert.equal(results[0]?.status, "failed");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0);
});

/* 附加：转链成功 + utm_* 剔除 + 密钥不进请求体 */
test("转链成功：合法 clickURL 返回 converted + targetUrl，输入剔除全部 utm_*", async () => {
  const clickURL = "https://union.click.jd.com/abc?a=1";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  const results = await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({
      config: CONFIG_SCENE2,
      transport,
      resolveShortLink: async () => ({
        finalUrl: `${FINAL_URL}?utm_source=wb&utm_medium=jingfen&utm_campaign=up&a=2#frag`,
      }),
    })
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);

  const body = seen[0]?.body ?? "";
  const parsed = new URLSearchParams(body);
  const paramJson = parsed.get("360buy_param_json") ?? "";
  assert.ok(!paramJson.includes("utm_"), "转链输入不得残留 utm_*");
  assert.ok(!paramJson.includes("jingfen"));
  assert.ok(paramJson.includes("12345678.html"));
  assert.equal(parsed.get("method"), "jd.union.open.promotion.common.get");
  assert.equal(parsed.get("sign")?.length, 32);
  assert.ok(!body.includes(CONFIG.appSecret), "密钥不得进入请求体");
});

test("京粉 detail：sceneId=1 直接转链，resolver 0 次", async () => {
  const raw = "https://jingfen.jd.com/detail/123456789.html";
  const clickURL = "https://union.click.jd.com/jingfen-ok";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  let resolveCalls = 0;
  const results = await convertJdShortLinks(
    raw,
    baseDeps({
      transport,
      resolveShortLink: async () => {
        resolveCalls += 1;
        return null;
      },
    })
  );

  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);
  assert.equal(resolveCalls, 0, "京粉 detail 已是最终物料，不再发跟随请求");
  const paramJson = new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "";
  assert.ok(paramJson.includes(raw));
  assert.ok(paramJson.includes('"sceneId":1'));
});

/* 附加：缓存键按 materialId+pid 生成，且复用注入的 cached() */
test("缓存：按 materialId+pid 生成 key 并复用 cached()", async () => {
  const keys: string[] = [];
  const cachedSpy = <T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => {
    keys.push(key);
    return fn();
  };
  const { transport } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({ config: CONFIG_SCENE2, transport, cached: cachedSpy, resolveShortLink: resolver })
  );
  assert.equal(keys.length, 1);
  assert.match(keys[0] ?? "", /^jdunion:[0-9a-f]{64}$/);
});

/* 2026-12-08：sceneId=1 主站 SKU 降级（生产当前配置），sceneId=2 才发请求 */
test("scene 权限：主站 SKU 仅 sceneId=2 可转，activity/jingfen 两个场景都可转", () => {
  assert.equal(canPromoteInScene("1", "sku"), false);
  assert.equal(canPromoteInScene("1", "activity"), true);
  assert.equal(canPromoteInScene("1", "jingfen"), true);
  assert.equal(canPromoteInScene("2", "sku"), true);
  assert.equal(canPromoteInScene("2", "activity"), true);
  assert.equal(canPromoteInScene("2", "jingfen"), true);
});

test("sceneId=1 + 主站 SKU 直链：unresolved + scene2_required，不发网关、不写缓存", async () => {
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  const keys: string[] = [];
  const cachedSpy = <T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => {
    keys.push(key);
    return fn();
  };
  const results = await convertJdShortLinks(
    FINAL_URL,
    baseDeps({ transport, cached: cachedSpy, resolveShortLink: resolver })
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(results[0]?.reason, "scene2_required");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0, "sceneId=1 下主站 SKU 不得再打网关");
  assert.equal(keys.length, 0, "skip 分支不得写缓存");
});

test("sceneId=1 + u.jd.com resolver 落到主站 SKU：resolver 可调用，但 transport 0 次", async () => {
  const calls: string[] = [];
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/ok"),
  }));
  const results = await convertJdShortLinks(
    "https://u.jd.com/aaaaaaa",
    baseDeps({
      transport,
      ...RAW_DIRECT_BLOCKED,
      resolveShortLink: async (url) => {
        calls.push(url);
        return { finalUrl: FINAL_URL };
      },
    })
  );
  assert.equal(calls.length, 1, "resolver 允许被调用：只有落地后才知是主站 SKU");
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(results[0]?.reason, "scene2_required");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0);
});

test("sceneId=2 + 主站 SKU：权限开通后沿用既有网关请求与 converted 路径", async () => {
  const clickURL = "https://union.click.jd.com/scene2";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  const results = await convertJdShortLinks(
    FINAL_URL,
    baseDeps({ config: CONFIG_SCENE2, transport, resolveShortLink: resolver })
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);
  assert.equal(results[0]?.reason, undefined);
  assert.equal(seen.length, 1);
  const payload = JSON.parse(
    new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "{}"
  ) as { promotionCodeReq: { sceneId: number } };
  assert.equal(payload.promotionCodeReq.sceneId, 2, "sceneId=2 必须原样下发");
});

/* 附加：isJdShortLink 收窄到 7 位以上，保护存量短路径链接 */
test("isJdShortLink：只拦 7 位以上 token 的短链，/abc、/a1 保持普通链接", () => {
  assert.equal(isJdShortLink("https://u.jd.com/e6TwUtB"), true);
  assert.equal(isJdShortLink("https://u.jd.com/e6TwUtB29.95"), true);
  assert.equal(isJdShortLink("https://3.cn/abc"), true);
  assert.equal(isJdShortLink("https://u.jd.com/abc"), false);
  assert.equal(isJdShortLink("https://u.jd.com/a1"), false);
  assert.equal(isJdShortLink("https://www.jd.com/"), false);
  assert.equal(isJdShortLink("javascript:alert(1)"), false);
});

/* 附加：stripTrackingParams / buildPromotionParams / deepAssertPublic */
test("stripTrackingParams：剔除全部 utm_* / jingfen 与 fragment", () => {
  assert.equal(
    stripTrackingParams(
      "https://item.jd.com/12345678.html?utm_source=wb&utm_campaign=x&utm_medium=jingfen&jingfen=1&a=2#frag"
    ),
    "https://item.jd.com/12345678.html?a=2"
  );
});

test("stripShopMention：按 path/query 结构判断，ID 后还有 spm/refer_share 也能截", () => {
  const cases: [string, string][] = [
    ["https://u.jd.com/mgj0y5t@Tom", "https://u.jd.com/mgj0y5t"],
    ["https://u.jd.com/mgj0y5t@Tom?x=1", "https://u.jd.com/mgj0y5t"],
    // 尾部裸 `@`：仍按短链 token 截断
    ["https://u.jd.com/mgj0y5t@", "https://u.jd.com/mgj0y5t"],
    [
      "https://item.taobao.com/item.htm?id=123456789@张三",
      "https://item.taobao.com/item.htm?id=123456789",
    ],
    [
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789@Tom",
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789",
    ],
    // M1：ID 后还有归因参数，`@` 仍属于尾部昵称
    [
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link@Tom",
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link",
    ],
    [
      "https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5@Tom",
      "https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5",
    ],
    [
      "https://item.taobao.com/item.htm?id=123456789&ns=1&abbucket=8@Tom",
      "https://item.taobao.com/item.htm?id=123456789&ns=1&abbucket=8",
    ],
    // ID 后只有短值 query（`x=a`）：`@b` 是合法 query 字符，必须原样保留
    [
      "https://item.taobao.com/item.htm?id=654321987&x=a@b",
      "https://item.taobao.com/item.htm?id=654321987&x=a@b",
    ],
    [
      "https://mobile.yangkeduo.com/goods.html?goods_id=987654321&x=a@b",
      "https://mobile.yangkeduo.com/goods.html?goods_id=987654321&x=a@b",
    ],
    // M2：京东商品直链 path 即 <数字>.html，不依赖 `@` 前是否 token
    ["https://item.jd.com/100012043978.html@Tom", "https://item.jd.com/100012043978.html"],
    // 3.cn 路径型短链
    ["https://3.cn/abc-def@Tom", "https://3.cn/abc-def"],
    // 查询里的 `@` 是合法字符：没有商品 ID 就不能截（M3）
    ["https://item.jd.com/1.html?x=a@b", "https://item.jd.com/1.html?x=a@b"],
    ["https://item.jd.com/1.html?x=abcdef@b", "https://item.jd.com/1.html?x=abcdef@b"],
    [
      "https://s.click.taobao.com/t?union_lens=abcdef@Tom",
      "https://s.click.taobao.com/t?union_lens=abcdef@Tom",
    ],
    // 3.cn 的 query 里 @ 也不是提及符
    ["https://3.cn/abc-def?x=a@b", "https://3.cn/abc-def?x=a@b"],
    // F2：host 大小写与默认端口不能影响截断
    ["https://U.JD.COM/mgj0y5t@Tom", "https://U.JD.COM/mgj0y5t"],
    ["https://u.jd.com:443/mgj0y5t@Tom", "https://u.jd.com:443/mgj0y5t"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(stripShopMention(input), expected, input);
  }

  // 非白名单 host / userinfo / 非 URL 一律原样返回，避免误伤
  const untouched = [
    "https://evil.example.com/abcdefg@Tom",
    "https://user:pw@u.jd.com/mgj0y5t@Tom",
    "not a url @Tom",
  ];
  for (const input of untouched) assert.equal(stripShopMention(input), input);
});

test("stripTrackingParams：归一化键与去 @昵称 后的干净 URL 收敛一致", () => {
  assert.equal(stripTrackingParams("https://u.jd.com/mgj0y5t@Tom"), "https://u.jd.com/mgj0y5t");
  assert.equal(
    stripTrackingParams("https://u.jd.com/mgj0y5t@Tom"),
    stripTrackingParams("https://u.jd.com/mgj0y5t")
  );
});

test("自检签名：去掉 sign 后再签一次必须与原 sign 一致（affiliate:check 的判据）", () => {
  // signParams 会把传入对象的全部 key 拼进摘要；拿「已含 sign 的对象」再签一次必然不等，
  // 自检脚本必须先摘掉 sign 再比对，否则会在凭据正确时误报「签名函数不稳定」。
  const params = buildPromotionParams(CONFIG, FINAL_URL, {
    timestamp: "2026-01-01 00:00:00",
  });
  const { sign, ...unsigned } = params;
  assert.equal(sign, signParams(unsigned, CONFIG.appSecret));
  // 反例：直接把含 sign 的对象再签一次，必然不等（这就是修复前的写法）
  assert.notEqual(sign, signParams(params, CONFIG.appSecret));
});

test("buildPromotionParams：字段齐全、签名可注入、不含密钥", () => {
  const params = buildPromotionParams(CONFIG, FINAL_URL, {
    timestamp: "2026-01-01 00:00:00",
    signer: () => "INJECTED",
  });
  assert.equal(params.method, "jd.union.open.promotion.common.get");
  assert.equal(params.app_key, CONFIG.appKey);
  assert.equal(params.timestamp, "2026-01-01 00:00:00");
  assert.equal(params.format, "json");
  assert.equal(params.v, "1.0");
  assert.equal(params.sign_method, "md5");
  assert.equal(params.sign, "INJECTED");
  // 默认 timestamp 必须是北京时间（UTC+8）；生产容器 TZ=UTC，退回 toISOString() 会差 8 小时
  const auto = buildPromotionParams(CONFIG, FINAL_URL, { signer: () => "INJECTED" });
  assert.match(auto.timestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const asUtcMs = Date.parse(`${auto.timestamp.replace(" ", "T")}Z`) - 8 * 3_600_000;
  assert.ok(Math.abs(asUtcMs - Date.now()) < 120_000, `timestamp 非北京时间: ${auto.timestamp}`);
  const req = JSON.parse(params["360buy_param_json"] ?? "{}") as {
    promotionCodeReq: {
      pid: string;
      siteId: string;
      positionId: string;
      sceneId: number;
      materialId: string;
    };
  };
  assert.equal(req.promotionCodeReq.pid, CONFIG.pid);
  assert.equal(req.promotionCodeReq.siteId, CONFIG.siteId);
  assert.equal(req.promotionCodeReq.positionId, CONFIG.positionId);
  assert.equal(req.promotionCodeReq.sceneId, 1);
  assert.equal(req.promotionCodeReq.materialId, FINAL_URL);
  assert.ok(!JSON.stringify(params).includes(CONFIG.appSecret));
  assert.equal(typeof deepAssertPublic, "function");
});

test("buildPromotionParams：subUnionId 与 pid 互斥，带归因时不下发 pid", () => {
  const params = buildPromotionParams(CONFIG, FINAL_URL, {
    timestamp: "2026-01-01 00:00:00",
    signer: () => "INJECTED",
    subUnionId: "post_123",
  });
  const req = JSON.parse(params["360buy_param_json"] ?? "{}") as {
    promotionCodeReq: {
      pid?: string;
      siteId: string;
      positionId: string;
      sceneId: number;
      materialId: string;
      subUnionId?: string;
    };
  };
  assert.equal(req.promotionCodeReq.pid, undefined);
  assert.equal(req.promotionCodeReq.siteId, CONFIG.siteId);
  assert.equal(req.promotionCodeReq.positionId, CONFIG.positionId);
  assert.equal(req.promotionCodeReq.sceneId, 1);
  assert.equal(req.promotionCodeReq.materialId, FINAL_URL);
  assert.equal(req.promotionCodeReq.subUnionId, "post_123");
});

/* 评审补充：重复 utm_medium 参数不得绕过上游归因判定 */
test("重复 utm_medium 参数不能绕过上游归因判定", () => {
  assert.equal(
    isUpstreamAffiliateUrl("https://item.jd.com/1.html?utm_medium=a&utm_medium=jingfen"),
    true
  );
});

/* 评审补充：非白名单 URL 不生成 <a>；京东短链走 /jump 中转（不直连上游送佣金） */
test("renderContent：京东短链走 /jump、非白名单 URL 不生成 <a>", () => {
  const out = renderContent("好价 https://u.jd.com/e6TwUtB 速冲 https://evil.example.com/x");
  assert.ok(!out.includes('href="https://u.jd.com/e6TwUtB"'));
  assert.ok(!out.includes('href="https://evil.example.com/x"'));
  assert.ok(out.includes("https://u.jd.com/e6TwUtB"));
});

/* 2026-11-18 需求：京东短链文字可点击，但 href 走站内 /jump 中转（未来接联盟不改正文） */
test("renderContent：京东短链走 /jump 中转，锚文本与原断言不变", () => {
  const out = renderContent("好价 https://u.jd.com/e6TwUtB 速冲");
  assert.ok(out.includes('href="/jump?u=https%3A%2F%2Fu.jd.com%2Fe6TwUtB"'));
  assert.ok(out.includes("https://u.jd.com/e6TwUtB"), "锚文本仍显示原始地址，可被复制/核对");
  assert.ok(!out.includes('href="https://u.jd.com/e6TwUtB"'), "不能直连上游短链送佣金");
});

test("renderContent：传 postId 时 /jump 带 p 归因位（未来联盟 post_<id>）", () => {
  const out = renderContent("好价 https://u.jd.com/e6TwUtB 速冲", 12345);
  // href 里的 & 会被 escapeHtml 转成 &amp;（浏览器解析回 &），这是正确 HTML 转义
  assert.ok(
    out.includes('href="/jump?u=https%3A%2F%2Fu.jd.com%2Fe6TwUtB&amp;p=12345"'),
    "详情页传 postId 后写入 p，供未来 subUnionId=post_<id> 归因"
  );
});

/* 评审补充：纯数字尾巴歧义大，整条拒绝而非截断 */
test("短链解析：纯数字尾巴整条拒绝", () => {
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/e6TwUtB9"), []);
  assert.deepEqual(parseJdShortLinks("https://u.jd.com/e6TwUtB999"), []);
});

test("sceneId=1 + 京东活动页：不误伤 activity，仍走网关", async () => {
  const activityUrl = "https://pro.jd.com/mall/active/AbC_123/index.html";
  const clickURL = "https://union.click.jd.com/activity-ok";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  const results = await convertJdShortLinks(
    activityUrl,
    baseDeps({
      transport,
      resolveShortLink: async () => ({ finalUrl: activityUrl }),
    })
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);
  assert.equal(results[0]?.reason, undefined);
  assert.equal(seen.length, 1, "activity 在 sceneId=1 下仍应发网关");
  const payload = JSON.parse(
    new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "{}"
  ) as { promotionCodeReq: { sceneId: number } };
  assert.equal(payload.promotionCodeReq.sceneId, 1);
});

test("限流：本地令牌桶满时等一个槽位重试一次，不把可转链记成 failed", async () => {
  const activityUrl = "https://pro.jd.com/mall/active/Retry_1/index.html";
  const clickURL = "https://union.click.jd.com/retry-ok";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  let gate = 0;
  const results = await convertJdShortLinks(
    activityUrl,
    baseDeps({
      transport,
      resolveShortLink: async () => ({ finalUrl: activityUrl }),
      rateLimit: () =>
        gate++ === 0
          ? { ok: false, remaining: 0, retryAfter: 1 }
          : { ok: true, remaining: 1, retryAfter: 0 },
    })
  );
  assert.equal(gate, 2, "第一次被限流后必须再申请一次配额");
  assert.equal(results[0]?.status, "converted");
  assert.equal(seen.length, 1);
});

test("限流：等一个槽位后仍被拒绝 → failed，transport 0 次", async () => {
  const activityUrl = "https://pro.jd.com/mall/active/Retry_2/index.html";
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/never"),
  }));
  const results = await convertJdShortLinks(
    activityUrl,
    baseDeps({
      transport,
      resolveShortLink: async () => ({ finalUrl: activityUrl }),
      rateLimit: () => ({ ok: false, remaining: 0, retryAfter: 1 }),
    })
  );
  assert.equal(results[0]?.status, "failed");
  assert.equal(seen.length, 0);
});

/* 2026-12-12：sceneId=1 下 u.jd.com 原链直传（先于 resolver，落地 SKU 也不再拦） */
test("原链直传：sceneId=1 的 u.jd.com 原链作 materialId 先打网关，resolver 返回主站 SKU 也 converted", async () => {
  const raw = "https://u.jd.com/e6TwUtB";
  const clickURL = "https://union-click.jd.com/raw-direct-ok";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  let resolveCalls = 0;

  const results = await convertJdShortLinks(
    `好价 ${raw} 速冲`,
    baseDeps({
      transport,
      subUnionId: "post_42",
      // 旧路径会把这条链跟到主站 SKU 并被 scene2_required 拦下；
      // 这里仍 converted，证明原链直传先执行、resolver 根本没被调用。
      resolveShortLink: async () => {
        resolveCalls += 1;
        return { finalUrl: FINAL_URL };
      },
    })
  );

  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);
  assert.equal(new URL(results[0]?.targetUrl ?? "").hostname, "union-click.jd.com");
  assert.equal(resolveCalls, 0, "原链直传成功时不得再跟随短链");
  assert.equal(seen.length, 1, "只打一次网关");

  const params = new URLSearchParams(seen[0]?.body ?? "");
  const payload = JSON.parse(params.get("360buy_param_json") ?? "{}") as {
    promotionCodeReq: { materialId: string; sceneId: number; subUnionId?: string; pid?: string };
  };
  assert.ok(
    payload.promotionCodeReq.materialId.includes("u.jd.com/e6TwUtB"),
    "materialId 必须是 u.jd.com 原始短链"
  );
  assert.equal(payload.promotionCodeReq.sceneId, 1);
  assert.equal(payload.promotionCodeReq.subUnionId, "post_42", "归因位与既有逻辑一致");
  assert.equal(payload.promotionCodeReq.pid, undefined, "带 subUnionId 时不下发 pid");
});

test("回退：u.jd.com 原链直传失败后沿用落地页 jingfen 路径", async () => {
  const raw = "https://u.jd.com/e6TwUtB";
  const jingfen = "https://jingfen.jd.com/detail/123456789.html";
  const clickURL = "https://union-click.jd.com/fallback-jingfen-ok";
  const { transport, seen } = makeTransport((req) => {
    const payload = JSON.parse(new URLSearchParams(req.body).get("360buy_param_json") ?? "{}") as {
      promotionCodeReq: { materialId: string };
    };
    if (payload.promotionCodeReq.materialId.includes("u.jd.com")) {
      // 原链直传返回业务码 2001214、无 clickURL → requestPromotion 视为失败
      return {
        status: 200,
        text: JSON.stringify({ code: "0", result: JSON.stringify({ code: "2001214" }) }),
      };
    }
    return { status: 200, text: clickResponse(clickURL) };
  });
  let resolveCalls = 0;

  const results = await convertJdShortLinks(
    raw,
    baseDeps({
      transport,
      resolveShortLink: async (url) => {
        resolveCalls += 1;
        assert.equal(url, raw);
        return { finalUrl: jingfen };
      },
    })
  );

  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, clickURL);
  assert.equal(resolveCalls, 1, "原链失败后必须回退到 resolver");
  assert.equal(seen.length, 2, "原链 1 次 + 回退 jingfen 1 次");

  const firstPayload = new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "";
  const secondPayload = new URLSearchParams(seen[1]?.body ?? "").get("360buy_param_json") ?? "";
  assert.ok(firstPayload.includes("u.jd.com/e6TwUtB"), "第一次请求必须是原链直传");
  assert.ok(secondPayload.includes(jingfen), "第二次请求必须是回退后的京粉落地页");
});

/* 2026-12-13：网关失败诊断用的纯函数——真实行为断言（affiliate-check 的 code/message 来源） */
test("网关响应提取：生产 responce 拼写 + getResult 字符串化 JSON 取到真实业务码", () => {
  const raw = JSON.stringify({ code: "2001104", message: "商品不在推广中" });
  const result = extractJdGatewayResult({
    code: 0,
    jd_union_open_promotion_common_get_responce: { getResult: raw },
  });
  assert.deepEqual(result, {
    code: "2001104",
    message: "商品不在推广中",
    raw,
  });
});

test("网关响应提取：标准 response 拼写 + result 字段同样取到 code/message", () => {
  const raw = JSON.stringify({ code: "200", data: { clickURL: "https://union-click.jd.com/x" } });
  const result = extractJdGatewayResult({
    jd_union_open_promotion_common_get_response: { result: raw },
  });
  assert.equal(result?.code, "200");
  assert.equal(result?.message, "");
  assert.equal(result?.raw, raw);
});

test("网关响应提取：无匹配顶层 key（仅 error_response / 空对象 / 非对象）返回 null 且不抛错", () => {
  assert.equal(extractJdGatewayResult({ error_response: { code: 21, zh_desc: "bad" } }), null);
  assert.equal(extractJdGatewayResult({}), null);
  assert.equal(extractJdGatewayResult(null), null);
  assert.equal(extractJdGatewayResult("not an object"), null);
});

test("网关响应提取：responsce（多一个 s 的错误拼写）不得被当作有效响应体", () => {
  const raw = JSON.stringify({ code: "9999999", message: "不应被识别" });
  assert.equal(
    extractJdGatewayResult({
      jd_union_open_promotion_common_get_responsce: { getResult: raw },
    }),
    null
  );
});

test("网关响应提取：内层是非 JSON 字符串时给出原始 message，不抛异常", () => {
  const payload = {
    jd_union_open_promotion_common_get_responce: { getResult: "网关直接返回纯文本错误" },
  };
  assert.deepEqual(extractJdGatewayResult(payload), {
    code: "",
    message: "网关直接返回纯文本错误",
    raw: "网关直接返回纯文本错误",
  });
});

/* 2026-12-16：http 官方链解析层归一化 + 活动页 @昵称/全角标点截断 */
test("parseJdShortLinks：http 官方 item/pro/jingfen 在解析层归一化为 https", () => {
  assert.deepEqual(parseJdShortLinks("好价 http://item.jd.com/100012043978.html 速冲"), [
    { rawUrl: "https://item.jd.com/100012043978.html", token: null, supported: true },
  ]);
  assert.deepEqual(
    parseJdShortLinks("活动 http://pro.jd.com/mall/active/AbC_123/index.html 速冲"),
    [{ rawUrl: "https://pro.jd.com/mall/active/AbC_123/index.html", token: null, supported: true }]
  );
  assert.deepEqual(parseJdShortLinks("京粉 http://jingfen.jd.com/detail/123456789.html 速冲"), [
    { rawUrl: "https://jingfen.jd.com/detail/123456789.html", token: null, supported: true },
  ]);
  // 校验函数本身仍是 https-only：归一化只发生在解析输入层，不放宽 extractJdMaterialId
  assert.equal(extractJdMaterialId("http://item.jd.com/100012043978.html"), null);
  assert.equal(extractJdMaterialId("http://pro.jd.com/mall/active/AbC_123/index.html"), null);
  assert.equal(extractJdMaterialId("http://jingfen.jd.com/detail/123456789.html"), null);
});

test("parseJdShortLinks：item/pro 活动页尾部 @Tom 正确截断，pro materialId 干净", () => {
  const itemHits = parseJdShortLinks("好价 https://item.jd.com/100012043978.html@Tom 速冲");
  assert.deepEqual(
    itemHits.map((h) => h.rawUrl),
    ["https://item.jd.com/100012043978.html"]
  );
  assert.deepEqual(extractJdMaterialId(itemHits[0]?.rawUrl ?? ""), {
    type: "sku",
    materialId: "https://item.jd.com/100012043978.html",
  });

  const proUrl = "https://pro.jd.com/mall/active/AbC_123/index.html";
  const proHits = parseJdShortLinks(`活动 ${proUrl}@Tom 拍1件`);
  assert.deepEqual(
    proHits.map((h) => h.rawUrl),
    [proUrl]
  );
  assert.deepEqual(extractJdMaterialId(proHits[0]?.rawUrl ?? ""), {
    type: "activity",
    materialId: proUrl,
  });
  assert.equal(stripShopMention(`${proUrl}@Tom`), proUrl);
  assert.equal(
    stripShopMention("https://pro.m.jd.com/mall/active/zzzzzz9999/@Tom"),
    "https://pro.m.jd.com/mall/active/zzzzzz9999/"
  );
});

test("parseJdShortLinks：全角标点不再污染 item/pro/jingfen 直链", () => {
  const item = parseJdShortLinks("好价 https://item.jd.com/100012043978.html；下一档");
  assert.deepEqual(
    item.map((h) => h.rawUrl),
    ["https://item.jd.com/100012043978.html"]
  );
  assert.deepEqual(extractJdMaterialId(item[0]?.rawUrl ?? ""), {
    type: "sku",
    materialId: "https://item.jd.com/100012043978.html",
  });

  const proUrl = "https://pro.jd.com/mall/active/AbC_123/index.html";
  for (const punct of ["；", "：", "」", "』", "”", "’"]) {
    const hits = parseJdShortLinks(`活动 ${proUrl}${punct}下一档`);
    assert.deepEqual(
      hits.map((h) => h.rawUrl),
      [proUrl],
      punct
    );
    assert.deepEqual(
      extractJdMaterialId(hits[0]?.rawUrl ?? ""),
      { type: "activity", materialId: proUrl },
      punct
    );
  }
  const quoted = parseJdShortLinks("“https://item.jd.com/100012043978.html”");
  assert.deepEqual(
    quoted.map((h) => h.rawUrl),
    ["https://item.jd.com/100012043978.html"]
  );
});

test("parseJdShortLinks：jingfen detail 紧贴 @ 或全角标点仍干净", () => {
  assert.deepEqual(
    parseJdShortLinks("好价 https://jingfen.jd.com/detail/123456789.html@Tom 速冲").map(
      (h) => h.rawUrl
    ),
    ["https://jingfen.jd.com/detail/123456789.html"]
  );
  assert.deepEqual(
    parseJdShortLinks("好价 https://jingfen.jd.com/detail/123456789.html；下一档").map(
      (h) => h.rawUrl
    ),
    ["https://jingfen.jd.com/detail/123456789.html"]
  );
  assert.deepEqual(
    parseJdShortLinks("好价 https://jingfen.jd.com/detail/123456789.html?x=1；下一档").map(
      (h) => h.rawUrl
    ),
    ["https://jingfen.jd.com/detail/123456789.html?x=1"]
  );
});

test("formatJdTimestamp：UTC+8 yyyy-MM-dd HH:mm:ss（对账脚本复用）", async () => {
  const { formatJdTimestamp } = await import("../src/lib/jd-union.ts");
  assert.equal(formatJdTimestamp(0), "1970-01-01 08:00:00");
  assert.equal(formatJdTimestamp(Date.UTC(2026, 11, 16, 0, 0, 0)), "2026-12-16 08:00:00");
});

/* 2026-12-16：可转优先分层——SKU 直链（tier 1）不得饿死活动页/京粉 detail（tier 0） */
test("parseJdShortLinks：8 条 SKU 直链后仍保留 pro 活动页与京粉 detail，结果按正文顺序", () => {
  const skus = Array.from({ length: 8 }, (_, i) => `https://item.jd.com/${100000000 + i + 1}.html`);
  const activity = "https://pro.jd.com/mall/active/AbC_123/index.html";
  const jingfen = "https://jingfen.jd.com/detail/123456789.html";
  const content = [...skus, activity, jingfen].join(" ");
  const hits = parseJdShortLinks(content);

  assert.equal(hits.length, 8, "单帖上限仍为 8 条");
  assert.ok(hits.every((hit) => hit.supported));
  assert.ok(
    hits.some((hit) => hit.rawUrl === activity),
    "tier0 活动页不得被前面的 8 条 SKU 挤出"
  );
  assert.ok(
    hits.some((hit) => hit.rawUrl === jingfen),
    "tier0 京粉 detail 不得被前面的 8 条 SKU 挤出"
  );
  // tier0 先占 2 个名额，剩余 6 个给 tier1 的前 6 条 SKU；最终按正文 index 升序返回
  assert.deepEqual(
    hits.map((hit) => hit.rawUrl),
    [...skus.slice(0, 6), activity, jingfen]
  );
  const order = [...skus, activity, jingfen];
  const indexes = hits.map((hit) => order.indexOf(hit.rawUrl));
  assert.deepEqual(
    indexes,
    [...indexes].sort((a, b) => a - b),
    "返回顺序必须按正文 index 升序"
  );
});

/* 2026-12-26：对齐 tb-union.waitTbUnionSlot 的有界轮询等槽（40ms，上限 <=1000ms） */
test("限流：40ms 有界轮询等槽直到成功，只发一次网关请求", async () => {
  const activityUrl = "https://pro.jd.com/mall/active/RateLimitWaitOk/index.html";
  const clickURL = "https://union.click.jd.com/wait-slot-ok";
  const { transport, seen } = makeTransport(() => ({ status: 200, text: clickResponse(clickURL) }));
  let gate = 0;
  const results = await convertJdShortLinks(
    activityUrl,
    baseDeps({
      config: { ...CONFIG, timeoutMs: 500 },
      transport,
      resolveShortLink: async () => ({ finalUrl: activityUrl }),
      rateLimit: () => {
        gate += 1;
        return gate <= 3
          ? { ok: false, remaining: 0, retryAfter: 1 }
          : { ok: true, remaining: 1, retryAfter: 0 };
      },
    })
  );
  assert.equal(gate, 4, "连续被拒后继续 40ms 轮询 rateLimit，而非一次即放弃");
  assert.equal(results[0]?.status, "converted");
  assert.equal(seen.length, 1, "等待只轮询本机令牌桶，不增加网关请求");
});

test("限流：有界超时后零额外网关请求，等待受 min(1000ms, timeoutMs) 约束", async () => {
  const activityUrl = "https://pro.jd.com/mall/active/RateLimitWaitTimeout/index.html";
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/never"),
  }));
  let gate = 0;
  const start = Date.now();
  const results = await convertJdShortLinks(
    activityUrl,
    baseDeps({
      config: { ...CONFIG, timeoutMs: 120 },
      transport,
      resolveShortLink: async () => ({ finalUrl: activityUrl }),
      rateLimit: () => {
        gate += 1;
        return { ok: false, remaining: 0, retryAfter: 1 };
      },
    })
  );
  const elapsed = Date.now() - start;
  assert.equal(results[0]?.status, "failed");
  assert.equal(seen.length, 0, "限流超时不得发网关请求");
  assert.ok(gate >= 2 && gate <= 5, `轮询次数应有界（实际 ${gate}）`);
  assert.ok(elapsed < 400, `等待应有界（实际 ${elapsed}ms）`);
});

test("限流：waitUnionSlot 注入时钟验证 40ms 轮询、上限 min(1000ms, timeoutMs) 与 qps<=0 立即失败", async () => {
  const { waitUnionSlot } = await import("../src/lib/jd-union.ts");
  let clock = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
  };
  let neverCalls = 0;
  const neverOk = () => {
    neverCalls += 1;
    return { ok: false, remaining: 0, retryAfter: 1 };
  };
  const timedOut = await waitUnionSlot(
    neverOk,
    "jdunion",
    { qps: 2, timeoutMs: 100 },
    sleep,
    () => clock
  );
  assert.equal(timedOut, false);
  assert.ok(clock <= 100, `等待总时长不超过 min(1000ms, timeoutMs)（实际 ${clock}ms）`);
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms === 40), "固定 40ms 轮询");
  assert.ok(neverCalls >= 2);

  let bigClock = 0;
  await waitUnionSlot(
    neverOk,
    "jdunion",
    { qps: 2, timeoutMs: 60_000 },
    async (ms) => {
      bigClock += ms;
    },
    () => bigClock
  );
  assert.ok(bigClock <= 1_000, `timeoutMs 很大时仍封顶 1000ms（实际 ${bigClock}ms）`);

  let waitClock = 0;
  let okCalls = 0;
  const succeeded = await waitUnionSlot(
    () => {
      okCalls += 1;
      return okCalls <= 2
        ? { ok: false, remaining: 0, retryAfter: 1 }
        : { ok: true, remaining: 1, retryAfter: 0 };
    },
    "jdunion",
    { qps: 2, timeoutMs: 200 },
    async (ms) => {
      waitClock += ms;
    },
    () => waitClock
  );
  assert.equal(succeeded, true);
  assert.equal(okCalls, 3);
  assert.equal(waitClock, 80, "等到槽位立即返回，不再多轮询");

  let zeroCalls = 0;
  const qpsZero = await waitUnionSlot(
    () => {
      zeroCalls += 1;
      return { ok: true, remaining: 1, retryAfter: 0 };
    },
    "jdunion",
    { qps: 0, timeoutMs: 500 },
    sleep,
    () => clock
  );
  assert.equal(qpsZero, false);
  assert.equal(zeroCalls, 0, "qps<=0 直接失败，不调用 rateLimit");
});

/* 2027-01-02：缓存键必须含 siteId/positionId，避免不同推广位共用推广链接 */
test("缓存：不同 positionId/siteId 不得共用缓存 key，两次转换都打网关且请求体位置正确", async () => {
  const keys: string[] = [];
  const cachedSpy = <T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => {
    keys.push(key);
    return fn();
  };
  const { transport, seen } = makeTransport(() => ({
    status: 200,
    text: clickResponse("https://union.click.jd.com/position-ok"),
  }));

  const configs: JdUnionConfig[] = [
    { ...CONFIG_SCENE2, siteId: "7654321", positionId: "99887766" },
    { ...CONFIG_SCENE2, siteId: "7654321", positionId: "11223344" },
    { ...CONFIG_SCENE2, siteId: "1234567", positionId: "11223344" },
  ];
  for (const config of configs) {
    const results = await convertJdShortLinks(
      FINAL_URL,
      baseDeps({ config, transport, cached: cachedSpy, resolveShortLink: resolver })
    );
    assert.equal(results[0]?.status, "converted");
  }

  assert.equal(seen.length, 3, "不同 siteId/positionId 各自调用 transport，不命中旧缓存");
  assert.equal(new Set(keys).size, 3, "缓存 key 必须含 siteId/positionId");
  seen.forEach((req, index) => {
    const payload = JSON.parse(new URLSearchParams(req.body).get("360buy_param_json") ?? "{}") as {
      promotionCodeReq: { siteId: string; positionId: string };
    };
    assert.equal(payload.promotionCodeReq.siteId, configs[index]?.siteId);
    assert.equal(payload.promotionCodeReq.positionId, configs[index]?.positionId);
  });
});
