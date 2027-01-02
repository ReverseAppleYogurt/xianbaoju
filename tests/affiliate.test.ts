import test, { mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dnsPromises from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";

import { AFFILIATE_MAX_LINKS, convertAffiliateLinks } from "../src/lib/affiliate.ts";
import { convertJdShortLinks, parseJdShortLinks } from "../src/lib/jd-union.ts";
import type { JdUnionConfig, Transport, TransportRequest } from "../src/lib/jd-union.ts";
import {
  buildPddCustomParameters,
  buildPddParams,
  convertPddLinks,
  extractPddGoodsId,
  extractPddGoodsSign,
  parsePddLinks,
  readPddUnionConfig,
  signPddParams,
} from "../src/lib/pdd-union.ts";
import type { PddDiagnostic, PddUnionConfig } from "../src/lib/pdd-union.ts";
import {
  convertTbLinks,
  extractTbTargetFromHtml,
  formatTopTimestamp,
  parseTbLinks,
  readTbUnionConfig,
  signTopParams,
  TB_GENERAL_LINK_METHOD,
  waitTbUnionSlot,
} from "../src/lib/tb-union.ts";
import type { TbUnionConfig } from "../src/lib/tb-union.ts";
import { readVipUnionConfig } from "../src/lib/vip-union.ts";
import { extractJdaUrl, isJdLandingPage, resolveShortLink } from "../src/lib/shortlink.ts";
import {
  isShopProductOrActivityPage,
  isUpstreamAffiliateLink,
  pickShopLink,
} from "../src/lib/shop-link.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/* ---------------- 公共夹具 ---------------- */

const JD_CONFIG: JdUnionConfig = {
  appKey: "jd-key",
  appSecret: "jd-secret-NEVER-LOG",
  pid: "1234567",
  siteId: "7654321",
  positionId: "99887766",
  apiUrl: "https://api.jd.com/routerjson",
  // sceneId=2 仅用于测试「权限开通后的主站 SKU 转换路径」，生产当前仍为 1。
  // 需要验证 sceneId=1 的降级行为时，用例内显式传 { ...JD_CONFIG, sceneId: "1" }。
  sceneId: "2",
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
  "PDD_UNION_QPS",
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

/* ---------------- 拼多多 ---------------- */

test("拼多多：解析 goods_id、无 goods_id 的短链留给 resolver", () => {
  const links = parsePddLinks(
    "好价 https://mobile.yangkeduo.com/goods.html?goods_id=123456789&x=1 还有 https://p.pinduoduo.com/AbCdEf 以及 https://yangkeduo.com/duo_coupon_landing.html?goods_id=987654321。"
  );
  assert.equal(links.length, 3);
  assert.equal(links[0]?.goodsId, "123456789");
  assert.equal(links[1]?.goodsId, null);
  assert.equal(links[2]?.goodsId, "987654321");
  assert.equal(parsePddLinks("https://evil.example.com/goods.html?goods_id=1").length, 0);
});

test("拼多多：尾部 @昵称 不进入 rawUrl，goods_id 仍正确，query 中间 @ 保留", () => {
  const links = parsePddLinks(
    "好价 https://mobile.yangkeduo.com/goods.html?goods_id=123456789@Tom " +
      "以及 https://mobile.yangkeduo.com/goods.html?goods_id=987654321&x=a@b"
  );
  assert.equal(links[0]?.rawUrl, "https://mobile.yangkeduo.com/goods.html?goods_id=123456789");
  assert.equal(links[0]?.goodsId, "123456789");
  assert.equal(
    links[1]?.rawUrl,
    "https://mobile.yangkeduo.com/goods.html?goods_id=987654321&x=a@b"
  );
  assert.equal(links[1]?.goodsId, "987654321");
});

test("拼多多：goods_id 后还有 refer_share 参数时尾部 @昵称 仍截断，ID 正确", () => {
  const links = parsePddLinks(
    "好价 https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link@Tom"
  );
  assert.equal(links.length, 1);
  assert.equal(links[0]?.goodsId, "123456789");
  assert.equal(
    links[0]?.rawUrl,
    "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link"
  );
});

test("拼多多：签名确定性、大写、与手工 MD5 一致、不含密钥", () => {
  const params = { type: "pdd.ddk.goods.detail", client_id: "c", timestamp: "1700000000" };
  const signature = signPddParams(params, "secret");
  assert.equal(signature.length, 32);
  assert.equal(signature, signature.toUpperCase());
  assert.ok(!signature.includes("secret"));
  const expected = crypto
    .createHash("md5")
    .update("secret" + "client_idc" + "timestamp1700000000" + "typepdd.ddk.goods.detail" + "secret")
    .digest("hex")
    .toUpperCase();
  assert.equal(signature, expected);
});

test("拼多多：未配置零请求；配置齐全才启用", async () => {
  await withEnv({}, () => {
    assert.equal(readPddUnionConfig(), null);
    assert.deepEqual(parsePddLinks("https://mobile.yangkeduo.com/goods.html?goods_id=123456"), [
      { rawUrl: "https://mobile.yangkeduo.com/goods.html?goods_id=123456", goodsId: "123456" },
    ]);
  });

  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const disabled = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_id=123456",
    {
      config: null,
      transport,
    }
  );
  assert.deepEqual(disabled, []);
  assert.equal(seen.length, 0, "未配置时不得发请求");

  await withEnv(
    {
      PDD_UNION_ENABLED: "1",
      PDD_UNION_CLIENT_ID: "id",
      PDD_UNION_CLIENT_SECRET: "sec",
      PDD_UNION_PID: "1_2",
    },
    () => {
      const config = readPddUnionConfig();
      assert.ok(config);
      assert.equal(config?.apiUrl, "https://gw-api.pinduoduo.com/api/router");
      assert.equal(config?.methodPromotion, "pdd.ddk.goods.promotion.url.generate");
    }
  );
});

test("唯品会：未启用或缺 PID 时禁用，启用后只暴露脱敏配置且零请求", async () => {
  await withEnv({}, () => {
    assert.equal(readVipUnionConfig(), null, "未启用必须禁用");
  });
  await withEnv({ VIP_UNION_PID: "0123456789abcdef0123456789abcdef" }, () => {
    assert.equal(readVipUnionConfig(), null, "只有 PID 而没有开关也必须禁用");
  });
  await withEnv({ VIP_UNION_ENABLED: "1" }, () => {
    assert.equal(readVipUnionConfig(), null, "只有开关而没有 PID 也必须禁用");
  });
  await withEnv(
    { VIP_UNION_ENABLED: "1", VIP_UNION_PID: "  0123456789abcdef0123456789abcdef  " },
    () => {
      assert.deepEqual(readVipUnionConfig(), { pid: "0123456789abcdef0123456789abcdef" });
    }
  );
});

test("拼多多：goods_sign 直转成功，custom_parameters 带上归因位", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));

  const results = await convertPddLinks(
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=123456789&goods_sign=SIGN123456",
    {
      config: PDD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      subUnionId: "post_42",
    }
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://p.pinduoduo.com/OurOwn1");
  assert.equal(seen.length, 1, "有 goods_sign 时只调用 promotion");
  const promotionBody = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(promotionBody.get("type"), PDD_CONFIG.methodPromotion);
  assert.match(promotionBody.get("custom_parameters") ?? "", /post_42/);
  assert.equal(promotionBody.get("p_id"), PDD_CONFIG.pid);
});

test("拼多多：网关返回 error_response 或非法域名时 failed 且不返回 targetUrl", async () => {
  const errorTransport = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({ error_response: { error_msg: "签名错误" } }),
  }));
  const r1 = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN123456",
    {
      config: PDD_CONFIG,
      transport: errorTransport.transport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: () => {},
    }
  );
  assert.equal(r1[0]?.status, "failed");
  assert.equal(r1[0]?.targetUrl, undefined);

  const evilTransport = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      goods_detail_response: { goods_details: [{ goods_sign: "SIGN123456" }] },
    }),
  }));
  const r2 = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN123456",
    {
      config: PDD_CONFIG,
      transport: evilTransport.transport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: () => {},
    }
  );
  // promotion 响应里没有推广链接 → failed
  assert.equal(r2[0]?.status, "failed");
});

const PDD_PROMO_OK = JSON.stringify({
  goods_promotion_url_generate_response: {
    goods_promotion_url_list: [{ mobile_short_url: "https://p.pinduoduo.com/OurOwn1" }],
  },
});

test("拼多多：extract goods_sign/goods_id，排除 file-link 群单短链", () => {
  const links = parsePddLinks(
    "券 https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=966631734931&goods_sign=E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC&x=1 " +
      "短链 https://p.pinduoduo.com/anFkdwPA " +
      "群单 https://file-link.pinduoduo.com/Lg4usnmuoY " +
      "群单页 https://mobile.yangkeduo.com/group7.html?group_order_id=1"
  );
  assert.equal(links.length, 2);
  assert.equal(links[0]?.goodsId, "966631734931");
  assert.equal(links[0]?.goodsSign, "E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC");
  assert.equal(links[1]?.goodsId, null);
  assert.equal(links[1]?.goodsSign, undefined);
  assert.equal(
    parsePddLinks("https://mobile.yangkeduo.com/goods.html?goods_id=123456789&group_order_id=1")
      .length,
    0,
    "group_order_id 单独出现也应排除"
  );
  assert.equal(parsePddLinks("https://mobile.yangkeduo.com/group.html").length, 0);
  assert.equal(
    parsePddLinks("https://sub.file-link.pinduoduo.com/abc").length,
    0,
    "file-link 子域同样排除"
  );
  assert.equal(
    extractPddGoodsSign("https://mobile.yangkeduo.com/goods.html?goodsSign=ABC123456"),
    "ABC123456"
  );
  assert.equal(
    extractPddGoodsId(
      "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=123456&goods_sign=SIGN123456"
    ),
    "123456"
  );
});

test("拼多多：goods_sign 直转只调用 promotion，custom_parameters 带 uid/sid/sub 且 ≤64 字节", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));
  const results = await convertPddLinks(
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=123456&goods_sign=E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC",
    {
      config: PDD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      subUnionId: "post_42",
    }
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(seen.length, 1, "有 goods_sign 时不再调用 detail");
  const body = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(body.get("type"), PDD_CONFIG.methodPromotion);
  assert.equal(body.get("p_id"), PDD_CONFIG.pid);
  assert.equal(
    body.get("goods_sign_list"),
    JSON.stringify(["E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC"])
  );
  const custom = JSON.parse(body.get("custom_parameters") ?? "{}") as Record<string, string>;
  assert.equal(custom.uid, "xianbaoju", "uid 固定渠道标识用于一次性授权备案");
  assert.equal(custom.sid, "post_42");
  assert.equal(custom.sub, "post_42");
  assert.ok(Buffer.byteLength(body.get("custom_parameters") ?? "", "utf8") <= 64);
  assert.equal(buildPddCustomParameters(undefined), JSON.stringify({ uid: "xianbaoju" }));
  const longCustom = buildPddCustomParameters(`post_${"x".repeat(80)}`);
  assert.ok(Buffer.byteLength(longCustom, "utf8") <= 64);
  assert.ok(JSON.parse(longCustom).uid.length > 0);
  const cjkCustom = buildPddCustomParameters("贴".repeat(40));
  assert.ok(Buffer.byteLength(cjkCustom, "utf8") <= 64, "非 ASCII 按 UTF-8 字节截断后仍 ≤64");
  assert.ok(JSON.parse(cjkCustom).uid.length > 0);
});

test("拼多多：p.pinduoduo 短链解析出 goods_sign 后直转，不调用 detail", async () => {
  let resolverCalls = 0;
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));
  const results = await convertPddLinks("好价 https://p.pinduoduo.com/anFkdwPA?sc=EFAC", {
    config: PDD_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    subUnionId: "post_43",
    resolveShortLink: async () => {
      resolverCalls++;
      return {
        finalUrl:
          "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=982566430329&pid=upstream&goods_sign=E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC",
      };
    },
  });
  assert.equal(resolverCalls, 1);
  assert.equal(results[0]?.rawUrl, "https://p.pinduoduo.com/anFkdwPA?sc=EFAC");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://p.pinduoduo.com/OurOwn1");
  assert.equal(seen.length, 1, "短链落地页带 goods_sign 时只调 promotion");
  assert.equal(new URLSearchParams(seen[0]?.body ?? "").get("type"), PDD_CONFIG.methodPromotion);
});

test("拼多多：仅 goods_sign 无 goods_id 的链接也可直转", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));
  const results = await convertPddLinks(
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_sign=E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC",
    { config: PDD_CONFIG, transport, cached: noCache, rateLimit: allowAll }
  );
  assert.equal(results[0]?.status, "converted");
  assert.equal(seen.length, 1);
});

test("拼多多：仅 goods_id（无 goods_sign）本地降级 unresolved，不发 detail 请求并记脱敏诊断", async () => {
  // stub transport 即使能返回 detail 成功响应，也绝不能被调用：goods_id_list 已官方下线（必 40004）。
  const { transport, seen } = recordingTransport(async (req) => {
    const body = new URLSearchParams(req.body);
    if (body.get("type") === PDD_CONFIG.methodDetail) {
      return {
        status: 200,
        text: JSON.stringify({
          goods_detail_response: { goods_details: [{ goods_sign: "SIGN123456" }] },
        }),
      };
    }
    return { status: 200, text: PDD_PROMO_OK };
  });
  const cacheKeys: string[] = [];
  const diagnostics: PddDiagnostic[] = [];
  const direct = "https://mobile.yangkeduo.com/goods.html?goods_id=123456789";
  const results = await convertPddLinks(direct, {
    config: PDD_CONFIG,
    transport,
    cached: async <T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => {
      cacheKeys.push(key);
      return fn();
    },
    rateLimit: allowAll,
    onDiagnostic: (info) => diagnostics.push(info),
  });
  assert.equal(results[0]?.status, "unresolved", "仅 goods_id 不能返回 failed，更不能 converted");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0, "不得发起 config.methodDetail（或任何网关）请求");
  assert.equal(cacheKeys.length, 0, "降级不写缓存");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.event, "pdd_union_failed");
  assert.equal(diagnostics[0]?.reason, "detail_goods_id_list_deprecated");
  assert.equal(diagnostics[0]?.stage, "goods_sign");
  const dump = JSON.stringify(diagnostics);
  assert.ok(!dump.includes("123456789"), "诊断不得回显完整 goods_id");
  assert.ok(!dump.includes(PDD_CONFIG.clientSecret), "诊断不得泄漏密钥");
  assert.ok(!dump.includes(PDD_CONFIG.pid), "诊断不得回显完整 pid");
  assert.ok(!dump.includes(direct), "诊断不得回显完整 URL");

  // 短链解析后仍只有 goods_id（无 goods_sign）同样本地降级，零网关请求
  const shortDiagnostics: PddDiagnostic[] = [];
  const shortResults = await convertPddLinks("https://p.pinduoduo.com/anFkdwPA", {
    config: PDD_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    resolveShortLink: async () => ({
      finalUrl: "https://mobile.yangkeduo.com/goods.html?goods_id=987654321",
    }),
    onDiagnostic: (info) => shortDiagnostics.push(info),
  });
  assert.equal(shortResults[0]?.status, "unresolved");
  assert.equal(seen.length, 0, "短链落地页只有 goods_id 时也不得发 detail 请求");
  assert.equal(shortDiagnostics[0]?.reason, "detail_goods_id_list_deprecated");

  // 统一入口同样暴露诊断、零请求（provider 与 ConvertResult 契约不变）
  const unifiedDiag: PddDiagnostic[] = [];
  const { transport: unifiedTransport, seen: unifiedSeen } = recordingTransport(() => ({
    status: 200,
    text: PDD_PROMO_OK,
  }));
  const unified = await convertAffiliateLinks(direct, {
    postId: 42,
    jd: { config: null },
    pdd: {
      config: PDD_CONFIG,
      transport: unifiedTransport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: (info) => unifiedDiag.push(info),
    },
    tb: { config: null },
  });
  assert.equal(unified.length, 1);
  assert.equal(unified[0]?.provider, "pdd");
  assert.equal(unified[0]?.status, "unresolved");
  assert.equal(unifiedSeen.length, 0);
  assert.equal(unifiedDiag[0]?.reason, "detail_goods_id_list_deprecated");
});

test("拼多多：promotion 报 error_response 时 failed 且诊断脱敏", async () => {
  const failSeen: TransportRequest[] = [];
  const errTransport: Transport = async (req) => {
    failSeen.push(req);
    return {
      status: 200,
      text: JSON.stringify({
        error_response: {
          error_code: "10001",
          sub_code: "20001",
          error_msg: `bad pid ${PDD_CONFIG.pid} secret ${PDD_CONFIG.clientSecret} client ${PDD_CONFIG.clientId}`,
        },
      }),
    };
  };
  const diagnostics: PddDiagnostic[] = [];
  const failed = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN123456",
    {
      config: PDD_CONFIG,
      transport: errTransport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: (info) => diagnostics.push(info),
    }
  );
  assert.equal(failed[0]?.status, "failed");
  assert.equal(failSeen.length, 1, "promotion 失败后不得重试");
  assert.equal(diagnostics[0]?.stage, "promotion");
  assert.equal(diagnostics[0]?.reason, "gateway_error");
  assert.equal(diagnostics[0]?.errorCode, "10001");
  assert.equal(diagnostics[0]?.subCode, "20001");
  assert.ok(diagnostics[0]?.message?.includes("***"));
  const dump = JSON.stringify(diagnostics);
  assert.ok(!dump.includes(PDD_CONFIG.clientSecret), "诊断不得泄漏密钥");
  assert.ok(!dump.includes(PDD_CONFIG.pid), "诊断不得回显完整 pid");
  assert.ok(!dump.includes(PDD_CONFIG.clientId), "诊断不得回显完整 clientId");

  const promoSign = "SIGN_A12345";
  const promoErrTransport = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      error_response: {
        error_code: "10002",
        sub_code: "60001",
        error_msg: "业务服务错误",
        sub_msg: `bad sign ${promoSign} client ${PDD_CONFIG.clientId}`,
      },
    }),
  }));
  const promoDiag: PddDiagnostic[] = [];
  const failedPromo = await convertPddLinks(
    `https://mobile.yangkeduo.com/goods.html?goods_sign=${promoSign}`,
    {
      config: PDD_CONFIG,
      transport: promoErrTransport.transport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: (info) => promoDiag.push(info),
    }
  );
  assert.equal(failedPromo[0]?.status, "failed");
  assert.equal(promoDiag[0]?.stage, "promotion");
  assert.equal(promoDiag[0]?.subCode, "60001");
  assert.ok(promoDiag[0]?.message?.includes("***"), "sub_msg 优先且已脱敏");
  assert.ok(
    !promoDiag[0]?.message?.includes("业务服务错误"),
    "优先输出 sub_msg 而非笼统 error_msg"
  );
  const promoDump = JSON.stringify(promoDiag);
  assert.ok(!promoDump.includes(promoSign), "诊断不得回显完整 goods_sign");
  assert.ok(!promoDump.includes(PDD_CONFIG.clientId), "诊断不得回显完整 clientId");
});

test("拼多多：缓存 key 按 goods_sign/方法隔离，默认 10 qps，限流等槽一次", async () => {
  await withEnv(
    {
      PDD_UNION_ENABLED: "1",
      PDD_UNION_CLIENT_ID: "id",
      PDD_UNION_CLIENT_SECRET: "sec",
      PDD_UNION_PID: "1_2",
    },
    () => {
      assert.equal(readPddUnionConfig()?.qps, 10);
    }
  );

  const keys: string[] = [];
  const { transport } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));
  const spyCache = async <T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => {
    keys.push(key);
    return fn();
  };
  const run = (
    content: string,
    opts: { methodPromotion?: string; subUnionId?: string; pid?: string } = {}
  ) =>
    convertPddLinks(content, {
      config: {
        ...PDD_CONFIG,
        methodPromotion: opts.methodPromotion ?? PDD_CONFIG.methodPromotion,
        pid: opts.pid ?? PDD_CONFIG.pid,
      },
      transport,
      cached: spyCache,
      rateLimit: allowAll,
      subUnionId: opts.subUnionId ?? "post_1",
    });
  await run("https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345");
  await run("https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_B12345");
  await run("https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345", {
    methodPromotion: "pdd.method.v2",
  });
  await run("https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345", {
    subUnionId: "post_2",
  });
  await run("https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345", { pid: "999_888" });
  assert.equal(
    new Set(keys).size,
    5,
    "不同 goods_sign / 方法名 / subUnionId / pid 不得共用缓存 key"
  );

  let limitCalls = 0;
  const rateLimitStub = () => {
    limitCalls++;
    return limitCalls === 1
      ? { ok: false, remaining: 0, retryAfter: 20 }
      : { ok: true, remaining: 99, retryAfter: 0 };
  };
  const start = Date.now();
  const retried = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345",
    {
      config: { ...PDD_CONFIG, qps: 50 },
      transport,
      cached: noCache,
      rateLimit: rateLimitStub,
    }
  );
  assert.equal(retried[0]?.status, "converted", "本机限流等槽后重试成功");
  assert.equal(limitCalls, 2);
  assert.ok(Date.now() - start >= 10, "确实等待了槽位");
});

test("拼多多：promotion 返回非白名单/非 https 目标时 failed", async () => {
  const badTransport = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      goods_promotion_url_generate_response: {
        goods_promotion_url_list: [{ mobile_short_url: "https://p.pinduoduo.com.evil.test/x" }],
      },
    }),
  }));
  const r = await convertPddLinks(
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_A12345",
    {
      config: PDD_CONFIG,
      transport: badTransport.transport,
      cached: noCache,
      rateLimit: allowAll,
      onDiagnostic: () => {},
    }
  );
  assert.equal(r[0]?.status, "failed");
  assert.equal(r[0]?.targetUrl, undefined);
});

/* ---------------- 淘宝 ---------------- */

test("淘宝：TOP 签名与 UTC+8 时间戳", () => {
  const params = { method: "taobao.tbk.dg.material.optional", app_key: "k", v: "2.0" };
  const signature = signTopParams(params, "sec");
  const expected = crypto
    .createHash("md5")
    .update("sec" + "app_keyk" + "methodtaobao.tbk.dg.material.optional" + "v2.0" + "sec")
    .digest("hex")
    .toUpperCase();
  assert.equal(signature, expected);
  assert.equal(formatTopTimestamp(Date.UTC(2026, 10, 8, 0, 0, 0)), "2026-11-08 08:00:00");
});

test("淘宝：缺 TB_UNION_METHOD 视为未配置（不猜接口名），解析只认淘系域", async () => {
  await withEnv(
    {
      TB_UNION_ENABLED: "1",
      TB_UNION_APP_KEY: "k",
      TB_UNION_APP_SECRET: "s",
      TB_UNION_ADZONE_ID: "1",
    },
    () => assert.equal(readTbUnionConfig(), null, "缺 method 必须禁用")
  );

  const links = parseTbLinks(
    "https://item.taobao.com/item.htm?id=654321987 与 https://detail.tmall.com/item.htm?id=111222333 与 https://evil.example.com/item.htm?id=1"
  );
  assert.equal(links.length, 2);
  assert.equal(links[0]?.itemId, "654321987");

  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  assert.deepEqual(
    await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
      config: null,
      transport,
    }),
    []
  );
  assert.equal(seen.length, 0);
});

test("淘宝：尾部 @昵称 不进入 rawUrl，itemId 仍正确，query 中间 @ 保留", () => {
  const links = parseTbLinks(
    "https://item.taobao.com/item.htm?id=123456789@张三 与 " +
      "https://item.taobao.com/item.htm?id=654321987&x=a@b"
  );
  assert.equal(links[0]?.rawUrl, "https://item.taobao.com/item.htm?id=123456789");
  assert.equal(links[0]?.itemId, "123456789");
  assert.equal(links[1]?.rawUrl, "https://item.taobao.com/item.htm?id=654321987&x=a@b");
  assert.equal(links[1]?.itemId, "654321987");
});

test("淘宝：id 后还有 spm 参数时尾部 @昵称 仍截断，itemId 正确", () => {
  const links = parseTbLinks(
    "好价 https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5@Tom"
  );
  assert.equal(links.length, 1);
  assert.equal(links[0]?.itemId, "123456789");
  assert.equal(
    links[0]?.rawUrl,
    "https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5"
  );
});

test("淘宝：成功转链，relation_id 在签名前进入参数表", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_material_optional_response: {
        result_list: { map_data: [{ click_url: "https://s.click.taobao.com/ours" }] },
      },
    }),
  }));
  const results = await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
    config: TB_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    subUnionId: "post_7",
  });
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://s.click.taobao.com/ours");

  const body = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(body.get("relation_id"), "post_7");
  const unsigned: Record<string, string> = {};
  for (const [k, v] of body) if (k !== "sign") unsigned[k] = v;
  assert.equal(
    body.get("sign"),
    signTopParams(unsigned, TB_CONFIG.appSecret),
    "relation_id 必须在签名内"
  );
});

test("淘宝：click_url 落到非白名单域时 failed", async () => {
  const { transport } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({ resp: { data: [{ click_url: "https://evil.example.com/steal" }] } }),
  }));
  const results = await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
    config: TB_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
  });
  assert.equal(results[0]?.status, "failed");
});

/* ---------------- 淘宝万能转链（taobao.tbk.dg.general.link.convert） ---------------- */

const TB_GENERAL_CONFIG: TbUnionConfig = {
  ...TB_CONFIG,
  method: TB_GENERAL_LINK_METHOD,
};

test("淘宝万能转链：中间页 HTML 抽取 s.click / uland / 商品目标", () => {
  const sclickHtml =
    '<script>var u = "https:\\/\\/s.click.taobao.com\\/t?e=abc\\u0026union_lens=xyz";</script>';
  assert.deepEqual(extractTbTargetFromHtml(sclickHtml), {
    kind: "material",
    value: "https://s.click.taobao.com/t?e=abc&union_lens=xyz",
  });

  const ulandHtml = '<a href="https://uland.taobao.com/coupon/edetail?e=xyz&amp;pid=mm_1">领券</a>';
  assert.deepEqual(extractTbTargetFromHtml(ulandHtml), {
    kind: "material",
    value: "https://uland.taobao.com/coupon/edetail?e=xyz&pid=mm_1",
  });

  const itemHtml =
    '<script>location.href="//item.taobao.com/item.htm?id=654321987&spm=a.b"</script>';
  assert.deepEqual(extractTbTargetFromHtml(itemHtml), { kind: "item", value: "654321987" });

  // 页面出现 scanError 字样但无目标链接时不能瞎猜
  assert.equal(extractTbTargetFromHtml("<html><body>scanError</body></html>"), null);
});

test("淘宝万能转链：直接送 material_list，不下发 relation_id，优先券后短链", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_general_link_convert_response: {
        data: {
          material_url_list: {
            material_url_list: [
              {
                input_material_url: "https://s.click.taobao.com/t?e=abc",
                link_info_dto: {
                  coupon_short_url: "https://s.click.taobao.com/coupon123",
                  cps_short_url: "https://s.click.taobao.com/cps123",
                },
                promotion_info_dto: { commission_rate: "6.00" },
              },
            ],
          },
          item_url_list: {},
        },
      },
    }),
  }));
  const results = await convertTbLinks("好价 https://s.click.taobao.com/t?e=abc", {
    config: TB_GENERAL_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    subUnionId: "post_7",
  });
  assert.equal(seen.length, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://s.click.taobao.com/coupon123");
  const body = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(body.get("method"), TB_GENERAL_LINK_METHOD);
  assert.equal(body.get("material_list"), "https://s.click.taobao.com/t?e=abc");
  assert.equal(body.get("relation_id"), null, "万能转链不得下发 relation_id");
  const unsigned: Record<string, string> = {};
  for (const [k, v] of body) if (k !== "sign") unsigned[k] = v;
  assert.equal(body.get("sign"), signTopParams(unsigned, TB_GENERAL_CONFIG.appSecret));
});

test("淘宝万能转链：m.tb.cn 抓页抽取目标，按 ≤5 批量分组并保序回填", async () => {
  const raw = Array.from({ length: 7 }, (_, i) => `https://m.tb.cn/h.item${i}`);
  const fetched: string[] = [];
  const fetchHtml = async (url: string) => {
    fetched.push(url);
    const index = Number(/item(\d+)$/.exec(url)?.[1] ?? "");
    const material = `https://s.click.taobao.com/t?e=m${index}`;
    return {
      status: 200,
      text: `<div>扫码提示 scanError.htm</div><script>var x="${material}";</script>`,
    };
  };
  const { transport, seen } = recordingTransport((req) => {
    const params = new URLSearchParams(req.body);
    const values = (params.get("material_list") ?? "").split(",");
    const list = values.map((value) => {
      const idx = Number(/m(\d+)$/.exec(value)?.[1] ?? "");
      if (idx === 5) {
        return { code: 102, msg: "该商品已下架", input_material_url: value, link_info_dto: {} };
      }
      return {
        input_material_url: value,
        link_info_dto: { cps_short_url: `https://s.click.taobao.com/cps${idx}` },
      };
    });
    return {
      status: 200,
      text: JSON.stringify({
        tbk_dg_general_link_convert_response: {
          data: { material_url_list: { material_url_list: list }, item_url_list: {} },
        },
      }),
    };
  });
  const results = await convertTbLinks(raw.join(" "), {
    config: TB_GENERAL_CONFIG,
    transport,
    fetchHtml,
    cached: noCache,
    rateLimit: allowAll,
  });
  assert.equal(fetched.length, 7);
  assert.equal(seen.length, 2, "7 个输入应拆成 5 + 2 两批");
  const batches = seen.map((req) =>
    (new URLSearchParams(req.body).get("material_list") ?? "").split(",")
  );
  assert.deepEqual(
    batches.map((batch) => batch.length).sort((a, b) => a - b),
    [2, 5]
  );
  assert.equal(new Set(batches.flat()).size, 7, "每个输入只出现一次");
  assert.equal(results.length, 7);
  for (let i = 0; i < 7; i++) {
    assert.equal(results[i]?.rawUrl, raw[i]);
    if (i === 5) {
      assert.equal(results[i]?.status, "failed");
      assert.equal(results[i]?.targetUrl, undefined);
    } else {
      assert.equal(results[i]?.status, "converted");
      assert.equal(results[i]?.targetUrl, `https://s.click.taobao.com/cps${i}`);
    }
  }
});

test("淘宝万能转链：商品直链走 item_id_list，非白名单候选被跳过", async () => {
  const { transport, seen } = recordingTransport((req) => {
    const params = new URLSearchParams(req.body);
    assert.equal(params.get("item_id_list"), "654321987");
    return {
      status: 200,
      text: JSON.stringify({
        tbk_dg_general_link_convert_response: {
          data: {
            item_url_list: {
              item_url_list: [
                {
                  input_item_id: "654321987",
                  link_info_dto: {
                    coupon_short_url: "https://evil.example.com/steal",
                    cps_short_url: "https://s.click.taobao.com/ok",
                  },
                },
              ],
            },
            material_url_list: {},
          },
        },
      }),
    };
  });
  const results = await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
    config: TB_GENERAL_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
  });
  assert.equal(seen.length, 1);
  const params = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(params.get("material_list"), null);
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://s.click.taobao.com/ok");
});

test("淘宝万能转链：中间页抓不到目标时 unresolved 且不发网关；302 跳 s.click 直接采用", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const unresolved = await convertTbLinks("https://m.tb.cn/h.broken", {
    config: TB_GENERAL_CONFIG,
    transport,
    fetchHtml: async () => null,
    cached: noCache,
    rateLimit: allowAll,
  });
  assert.equal(unresolved[0]?.status, "unresolved");
  assert.equal(seen.length, 0);

  const fetchCalls: string[] = [];
  const redirectFetch = async (url: string) => {
    fetchCalls.push(url);
    if (fetchCalls.length === 1) {
      return { status: 302, text: "", location: "https://m.tb.cn/h.next" };
    }
    return { status: 302, text: "", location: "https://s.click.taobao.com/t?e=redirected" };
  };
  const { transport: transport2, seen: seen2 } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_general_link_convert_response: {
        data: {
          material_url_list: {
            material_url_list: [
              {
                input_material_url: "https://s.click.taobao.com/t?e=redirected",
                link_info_dto: { cps_long_url: "https://uland.taobao.com/long/ok" },
              },
            ],
          },
        },
      },
    }),
  }));
  const converted = await convertTbLinks("https://m.tb.cn/h.start", {
    config: TB_GENERAL_CONFIG,
    transport: transport2,
    fetchHtml: redirectFetch,
    cached: noCache,
    rateLimit: allowAll,
  });
  assert.deepEqual(fetchCalls, ["https://m.tb.cn/h.start", "https://m.tb.cn/h.next"]);
  assert.equal(seen2.length, 1);
  assert.equal(
    new URLSearchParams(seen2[0]?.body ?? "").get("material_list"),
    "https://s.click.taobao.com/t?e=redirected"
  );
  assert.equal(converted[0]?.status, "converted");
  assert.equal(converted[0]?.targetUrl, "https://uland.taobao.com/long/ok");
});

/* ---------------- 短链解析（纯函数部分） ---------------- */

test("短链：u.jd.com 中转地址提取与京东落地页判定", () => {
  const html =
    "<script>location.href='https://u.jd.com/jda?e=1000521676&p=JF8BASkJK1olWAQLUV5eC00RBV8'</script>";
  assert.equal(
    extractJdaUrl(html),
    "https://u.jd.com/jda?e=1000521676&p=JF8BASkJK1olWAQLUV5eC00RBV8"
  );
  assert.equal(extractJdaUrl(""), null);

  assert.equal(isJdLandingPage("https://item.jd.com/100207553379.html?utm_source=x"), true);
  assert.equal(isJdLandingPage("https://item.m.jd.com/product/100207553379.html"), true);
  assert.equal(isJdLandingPage("https://plus.m.jd.com/page/oss/rights/points/index"), false);
  assert.equal(isJdLandingPage("https://pro.jd.com/mall/active/AbC_123/index.html"), true);
  assert.equal(isJdLandingPage("https://cfe.m.jd.com/privatedomain/risk_handler/0310/"), false);
  assert.equal(isJdLandingPage("https://u.jd.com/eGeOky3"), false);
  assert.equal(isJdLandingPage("http://item.jd.com/100207553379.html"), false);
});

test("短链：内网/本机地址直接拒绝，不发请求", async () => {
  for (const bad of [
    "http://169.254.169.254/latest/meta-data",
    "http://127.0.0.1:3000/",
    "http://localhost/",
  ]) {
    assert.equal(await resolveShortLink(bad, AbortSignal.timeout(1000)), null, `应拒绝 ${bad}`);
  }
});

/* ---------------- 统一入口 ---------------- */

test("统一入口：三平台都未配置时返回空数组且零请求", async () => {
  await withEnv({}, async () => {
    const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
    const results = await convertAffiliateLinks(
      "https://u.jd.com/eGeOky3 与 https://mobile.yangkeduo.com/goods.html?goods_id=123456 与 https://item.taobao.com/item.htm?id=654321987",
      { postId: 24907, transport }
    );
    assert.deepEqual(results, []);
    assert.equal(seen.length, 0, "未配置时不得发出任何请求");
  });
});

test("统一入口：只开京东时仅产出京东链接，按钮文案说清去处", async () => {
  const { transport } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({
          code: "200",
          data: { clickURL: "https://union.click.jd.com/abc" },
        }),
      },
    }),
  }));

  const results = await convertAffiliateLinks("好价 https://u.jd.com/eGeOky3 速冲", {
    postId: 24907,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      resolveShortLink: async () => ({
        finalUrl: "https://item.jd.com/100207553379.html?utm_source=x",
      }),
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.provider, "jd");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://union.click.jd.com/abc");
  assert.equal(results[0]?.label, "去京东购买");
});

test("统一入口：京东风控页（cfe / risk_handler）不被当作官方落地页直接收下", async () => {
  // 来源站同源中转页的内层是 cfe 风控页：口径必须与 shortlink.ts 的 isJdLandingPage 对齐，
  // 否则风控页挂在 jd.com 后缀上会被 isShopHost 当成「官方落地页」直接进转链候选。
  const cfe = "https://cfe.m.jd.com/privatedomain/risk_handler/0310/?e=abc";
  const wrapper = `https://www.cjx8.com/jump?u=${encodeURIComponent(cfe)}`;
  const { transport, seen } = recordingTransport(() => ({ status: 500, text: "" }));
  const resolved: string[] = [];
  const results = await convertAffiliateLinks(`好价 ${wrapper} 速抢`, {
    postId: 24907,
    sourceUrls: ["https://www.cjx8.com/post/123"],
    resolveShortLink: async (raw) => {
      resolved.push(raw);
      return { finalUrl: cfe };
    },
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
  });
  assert.deepEqual(results, [], "风控页不得产出转链结果");
  // 未修前：内层 cfe 直接通过白名单被收下，resolver 一次都不调；修后必须交给 resolver 复核
  assert.deepEqual(resolved, [wrapper], "内层是风控页时必须走 resolver 复核，不能直接当官方落地页");
  assert.equal(seen.length, 0, "不得为风控页发起转链请求");
});

test("京东：sceneId=1 时主站 SKU 降级为 unresolved + reason，不发网关", async () => {
  // 生产当前 JD_UNION_SCENE_ID=1：主站数字 SKU 网关必然 2001707，转换层必须本地降级。
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({
          code: "200",
          data: { clickURL: "https://union.click.jd.com/abc" },
        }),
      },
    }),
  }));

  const results = await convertAffiliateLinks("https://item.jd.com/100207553379.html", {
    postId: 1,
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(results[0]?.reason, "scene2_required");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0, "sceneId=1 下不得为主站 SKU 发起网关请求");
});

test("京东：subUnionId 进入 360buy_param_json，且不同帖子缓存键不同", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({
          code: "200",
          data: { clickURL: "https://union.click.jd.com/abc" },
        }),
      },
    }),
  }));

  await convertJdShortLinks("https://u.jd.com/eGeOky3", {
    config: JD_CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    assertPublic: async () => {},
    resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
    subUnionId: "post_24907",
  });

  const body = new URLSearchParams(seen[0]?.body ?? "");
  const payload = JSON.parse(body.get("360buy_param_json") ?? "{}") as {
    promotionCodeReq: { subUnionId?: string };
  };
  assert.equal(payload.promotionCodeReq.subUnionId, "post_24907");
});

test("拼多多：buildPddParams 带公共参数与签名，且不含密钥", () => {
  const params = buildPddParams(
    PDD_CONFIG,
    PDD_CONFIG.methodPromotion,
    { p_id: PDD_CONFIG.pid },
    { timestamp: "1700000000", signer: () => "INJECTED" }
  );
  assert.equal(params.type, PDD_CONFIG.methodPromotion);
  assert.equal(params.client_id, PDD_CONFIG.clientId);
  assert.equal(params.timestamp, "1700000000");
  assert.equal(params.data_type, "JSON");
  assert.equal(params.version, "V1");
  assert.equal(params.sign, "INJECTED");
  assert.ok(!JSON.stringify(params).includes(PDD_CONFIG.clientSecret));
});

/* ---------------- 短链解析：注入 fetch 覆盖跳转循环 ---------------- */

/** 离线跑解析循环：mock DNS 到公网 IP，避免依赖真实网络；生产默认仍拒绝内网 */
async function withPrivateAllowed<T>(fn: () => Promise<T>): Promise<T> {
  const lookup = mock.method(dnsPromises, "lookup", ((_host: string) =>
    Promise.resolve([
      { address: "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  try {
    return await fn();
  } finally {
    lookup.mock.restore();
  }
}

function stubFetch(handler: (url: string) => Response): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url);
  }) as typeof fetch;
}

test("短链：u.jd.com 的 HTML 中转 + 302 商品页，命中即停（不发第三跳）", async () => {
  await withPrivateAllowed(async () => {
    const seen: string[] = [];
    const fetchImpl = stubFetch((url) => {
      seen.push(url);
      if (url === "https://u.jd.com/eGeOky3") {
        return new Response("<script>location.href='https://u.jd.com/jda?e=1&p=ABC'</script>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url === "https://u.jd.com/jda?e=1&p=ABC") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://item.jd.com/100207553379.html?utm_source=x" },
        });
      }
      return new Response("should not be fetched", { status: 500 });
    });

    const resolved = await resolveShortLink(
      "https://u.jd.com/eGeOky3",
      AbortSignal.timeout(2000),
      fetchImpl
    );
    assert.equal(resolved?.finalUrl, "https://item.jd.com/100207553379.html?utm_source=x");
    assert.equal(seen.length, 2, "命中商品页后不得再跟到风控页");
  });
});

test("短链：非商品落地页回传最后一跳，停在短链域则返回 null", async () => {
  await withPrivateAllowed(async () => {
    const plusFetch = stubFetch((url) => {
      if (url.includes("u.jd.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://plus.m.jd.com/page/oss/rights/points/index" },
        });
      }
      return new Response("<html>login</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const resolved = await resolveShortLink(
      "https://u.jd.com/eOeAjP1",
      AbortSignal.timeout(2000),
      plusFetch
    );
    assert.equal(resolved?.finalUrl, "https://plus.m.jd.com/page/oss/rights/points/index");

    // 一直停在 u.jd.com：不能把短链本身当落地页
    const loopFetch = stubFetch(
      (url) =>
        new Response(null, {
          status: 302,
          headers: { location: `${url}${url.endsWith("x") ? "y" : "x"}` },
        })
    );
    assert.equal(
      await resolveShortLink("https://u.jd.com/a", AbortSignal.timeout(2000), loopFetch),
      null
    );
  });
});

test("短链：重定向跳数有上限（不会变成请求风暴）", async () => {
  await withPrivateAllowed(async () => {
    let calls = 0;
    const fetchImpl = stubFetch((url) => {
      calls++;
      return new Response(null, { status: 302, headers: { location: `${url}h` } });
    });
    const resolved = await resolveShortLink(
      "https://u.jd.com/eGeOky3",
      AbortSignal.timeout(3000),
      fetchImpl
    );
    assert.equal(resolved, null, "停在短链域必须判失败");
    assert.ok(calls <= 8, `跳数必须有上限，实际发起 ${calls} 次`);
  });
});

/* ---------------- 自有短链放行（provider 语义） ---------------- */

test("京东：acceptOwnShortLink 打开后接受联盟返回的 u.jd.com 短链，关闭时拒绝", async () => {
  const clickResponse = JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      result: JSON.stringify({ code: "200", data: { clickURL: "https://u.jd.com/ourOwn1" } }),
    },
  });

  const on = recordingTransport(() => ({ status: 200, text: clickResponse }));
  const accepted = await convertJdShortLinks("https://u.jd.com/eGeOky3", {
    config: { ...JD_CONFIG, acceptOwnShortLink: true },
    transport: on.transport,
    cached: noCache,
    rateLimit: allowAll,
    assertPublic: async () => {},
    resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
  });
  assert.equal(accepted[0]?.status, "converted");
  assert.equal(accepted[0]?.targetUrl, "https://u.jd.com/ourOwn1");

  const off = recordingTransport(() => ({ status: 200, text: clickResponse }));
  const rejected = await convertJdShortLinks("https://u.jd.com/eGeOky3", {
    config: { ...JD_CONFIG, acceptOwnShortLink: false },
    transport: off.transport,
    cached: noCache,
    rateLimit: allowAll,
    assertPublic: async () => {},
    resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
  });
  assert.equal(rejected[0]?.status, "failed");
  assert.equal(rejected[0]?.targetUrl, undefined);
});

/* ---------------- 预算与异常隔离 ---------------- */

test("预算：到点后不再发起网络调用，剩余链接快速判 unresolved", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({ code: "200", data: { clickURL: "https://union.click.jd.com/x" } }),
      },
    }),
  }));

  const started = Date.now();
  const results = await convertAffiliateLinks("https://u.jd.com/eGeOky3", {
    postId: 1,
    budgetMs: 5,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      // 故意慢于预算：预算到点后必须直接放弃，而不是继续等
      resolveShortLink: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { finalUrl: "https://item.jd.com/100207553379.html" };
      },
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.ok(Date.now() - started < 1000, "预算到点必须快速返回");
  assert.equal(seen.length, 0, "预算耗尽后不得再打网关");
  // 到点时可能停在 unresolved（短链没解析完）或 failed（解析完了但网关被预算掐断），
  // 唯一不能出现的是 converted —— 那意味着预算形同虚设。
  assert.notEqual(results[0]?.status, "converted");
});

test("预算：transport 保留 provider 单请求 timeoutMs，80ms 即 abort，不被 8s 预算吞掉", async () => {
  let calls = 0;
  let abortDelayMs: number | undefined;
  const transport: Transport = async (req) => {
    calls += 1;
    const started = Date.now();
    await new Promise<void>((resolve) => {
      if (req.signal.aborted) {
        abortDelayMs = Date.now() - started;
        resolve();
        return;
      }
      // 兜底解除等待：若实现丢弃 req.signal，快速失败而不是卡满 8s 预算
      const watchdog = setTimeout(resolve, 500);
      req.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(watchdog);
          abortDelayMs = Date.now() - started;
          resolve();
        },
        { once: true }
      );
    });
    return { status: 0, text: "" };
  };

  const results = await convertAffiliateLinks("https://item.jd.com/100207553379.html", {
    postId: 993,
    budgetMs: 8_000,
    jd: {
      config: { ...JD_CONFIG, timeoutMs: 80 },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(calls, 1, "京东网关应被调一次");
  assert.notEqual(abortDelayMs, undefined, "transport 必须收到会在单请求超时时 abort 的 signal");
  assert.ok(
    (abortDelayMs ?? Infinity) >= 50 && (abortDelayMs ?? Infinity) < 300,
    `应在 ~80ms 触发 abort 而非等待 8s 预算，实际 ${abortDelayMs}ms`
  );
  assert.equal(
    results.some((r) => r.status === "converted"),
    false
  );
});

test("预算：预算耗尽后 boundedTransport 直接返回 status 0，不再调用 transport", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const results = await convertAffiliateLinks("https://item.jd.com/100207553379.html", {
    postId: 994,
    budgetMs: 50,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {
        // 拖过整轮预算后再进入 transport
        await new Promise((resolve) => setTimeout(resolve, 120));
      },
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(seen.length, 0, "预算耗尽时不得再调用 transport");
  assert.equal(
    results.some((r) => r.status === "converted"),
    false
  );
});

test("异常隔离：某平台内部抛错时其它平台结果照常返回", async () => {
  await withEnv({}, async () => {
    const results = await convertAffiliateLinks("https://u.jd.com/eGeOky3", {
      postId: 1,
      // 用 getter 抛错模拟「某一路在 try 之外炸掉」
      jd: {
        get config() {
          throw new Error("boom");
        },
      } as unknown as { config: JdUnionConfig },
      pdd: { config: null },
      tb: { config: null },
    });
    assert.deepEqual(results, [], "一路炸掉不能让整个调用 reject");
  });
});

test("京东：正文商品直链（item.jd.com / pro.jd.com）也纳入转链", () => {
  const sku = parseJdShortLinks("直达 https://item.jd.com/100207553379.html?utm_source=x 速冲");
  assert.equal(sku.length, 1);
  assert.equal(sku[0]?.supported, true);
  assert.equal(sku[0]?.token, null, "直链没有短链 token");

  const activity = parseJdShortLinks("活动 https://pro.jd.com/mall/active/AbC_123/index.html");
  assert.equal(activity.length, 1);
  assert.equal(activity[0]?.supported, true);

  // 非商品路径不猜
  assert.deepEqual(parseJdShortLinks("https://item.jd.com/abc.html"), []);
  // 短链与直链混排时按出现顺序、去重
  const mixed = parseJdShortLinks(
    "https://item.jd.com/100207553379.html 和 https://u.jd.com/eGeOky3"
  );
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0]?.rawUrl, "https://item.jd.com/100207553379.html");
});

test("归因位：显式传空串表示不下发子归因，参数里不应出现 subUnionId", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      jd_union_open_promotion_common_get_response: {
        result: JSON.stringify({ code: "200", data: { clickURL: "https://union.click.jd.com/x" } }),
      },
    }),
  }));

  await convertAffiliateLinks("https://u.jd.com/eGeOky3", {
    subUnionId: "",
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
    },
    pdd: { config: null },
    tb: { config: null },
  });

  const payload = JSON.parse(
    new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "{}"
  ) as { promotionCodeReq: Record<string, string> };
  assert.equal(payload.promotionCodeReq.subUnionId, undefined);
});

/* ---------------- 来源 URL / 锚点 href 全覆盖（Task #1） ---------------- */

test("来源 URL：extraUrls 参与转链，上游归因链与聚合站详情页被过滤", async () => {
  const clickResponse = JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      result: JSON.stringify({
        code: "200",
        data: { clickURL: "https://union.click.jd.com/ours" },
      }),
    },
  });
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: clickResponse }));
  const results = await convertAffiliateLinks("点此下单", {
    postId: 1,
    extraUrls: [
      "https://item.jd.com/100012043978.html?utm_source=x",
      "https://s.click.taobao.com/t?e=abcdef",
      "https://p.pinduoduo.com/AbCdEf",
      "https://m.tb.cn/h.abc123",
      "https://3.cn/abc-def",
      "https://www.cjx8.com/post/123",
      "https://news.ixbk.net/detail/1",
      "https://evil.example.org/x?u=https://item.jd.com/1.html",
    ],
    // 顶层注入 no-op resolver：3.cn 已知短链会进入 inbound 解析层，这里必须离线
    resolveShortLink: async () => null,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      // JD provider 对直链也会调 resolver；这里直接回传同一商品页（不触网）
      resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100012043978.html" }),
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(results.length, 1, "只有京东商品直链能进入转链");
  assert.equal(results[0]?.rawUrl, "https://item.jd.com/100012043978.html?utm_source=x");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1, "上游归因链不能触发任何网关请求");
});

test("来源 URL：u.jd.com 真短链交给 provider，短 token 与其它上游链丢弃", async () => {
  const clickResponse = JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      result: JSON.stringify({
        code: "200",
        data: { clickURL: "https://union.click.jd.com/ours" },
      }),
    },
  });
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: clickResponse }));
  const results = await convertAffiliateLinks("", {
    postId: 2,
    extraUrls: [
      "https://u.jd.com/eGeOky3",
      "https://u.jd.com/abc",
      "https://s.click.taobao.com/t?e=abcdef",
    ],
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
      resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
    },
    pdd: { config: null },
    tb: { config: null },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.rawUrl, "https://u.jd.com/eGeOky3");
  assert.equal(results[0]?.status, "converted");
  assert.equal(seen.length, 1);
});

test("来源站内 /link/<id>：同源中转页解析后转我方京东推广链接", async () => {
  const clickResponse = JSON.stringify({
    jd_union_open_promotion_common_get_response: {
      result: JSON.stringify({
        code: "200",
        data: { clickURL: "https://union.click.jd.com/ours" },
      }),
    },
  });
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: clickResponse }));
  const resolved: string[] = [];
  const results = await convertAffiliateLinks("", {
    postId: 3,
    sourceUrls: ["https://www.cjx8.com/post/123"],
    extraUrls: ["https://www.cjx8.com/link/9"],
    jd: {
      config: { ...JD_CONFIG, sceneId: "2" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async (url) => {
      resolved.push(url);
      if (url === "https://www.cjx8.com/link/9") {
        return { finalUrl: "https://item.jd.com/100012043978.html" };
      }
      return null;
    },
  });

  assert.deepEqual(resolved, ["https://www.cjx8.com/link/9"], "只跟随来源站同源中转页");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.rawUrl, "https://item.jd.com/100012043978.html");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1, "entry URL 与主站 SKU 共一次网关请求");
});

test("京粉 detail 进入转链输入，/item/abc 仍被丢弃", async () => {
  const { affiliateExtraUrls } = await import("../src/lib/affiliate.ts");
  assert.deepEqual(affiliateExtraUrls(["https://jingfen.jd.com/detail/123456789.html"]), [
    "https://jingfen.jd.com/detail/123456789.html",
  ]);
  assert.deepEqual(affiliateExtraUrls(["https://jingfen.jd.com/item/abc"]), []);
});

test("锚点 href：提取绝对 http(s) 并解码实体，转链输入仍过滤上游短链", async () => {
  const { affiliateExtraUrls, extractAnchorHrefs } = await import("../src/lib/affiliate.ts");
  const html = [
    `<a href='https://item.jd.com/100012043978.html?a=1&amp;b=2'>下单</a>`,
    `<a href="/link/123">站内跳转</a>`,
    `<a href="javascript:void(0)">无效</a>`,
    `<a href="https://m.tb.cn/h.abc123">淘宝</a>`,
  ].join("");

  const hrefs = extractAnchorHrefs(html);
  assert.deepEqual(hrefs, [
    "https://item.jd.com/100012043978.html?a=1&b=2",
    "https://m.tb.cn/h.abc123",
  ]);
  assert.deepEqual(
    affiliateExtraUrls([
      ...hrefs,
      "https://www.cjx8.com/post/1",
      "https://evil.example.org/x",
      "https://www.weibo.com/u/1",
      null,
    ]),
    ["https://item.jd.com/100012043978.html?a=1&b=2"],
    "m.tb.cn 是上游归因链，聚合站/微博详情也不是商品落地页"
  );
});

test("未配置：extraUrls 带来商品 URL 也不发请求、不产出结果", async () => {
  await withEnv({}, async () => {
    const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
    const results = await convertAffiliateLinks("点此下单", {
      postId: 9,
      extraUrls: ["https://item.jd.com/100012043978.html"],
      transport,
    });
    assert.deepEqual(results, []);
    assert.equal(seen.length, 0, "三家未配置时零请求零结果");
  });
});

test("链接上限：统一常量为 8，三平台本地上限同值且来源解析不再硬编码", () => {
  assert.equal(AFFILIATE_MAX_LINKS, 8);
  const affiliateSource = readSource("src/lib/affiliate.ts");
  assert.match(affiliateSource, /export const AFFILIATE_MAX_LINKS = 8;/);
  assert.match(affiliateSource, /if \(out\.length >= AFFILIATE_MAX_LINKS\) break;/);
  assert.doesNotMatch(affiliateSource, /out\.length >= 8\b/, "来源页解析不能保留硬编码 8");

  // affiliate.ts 直接 import 三个平台模块，平台侧反向 import 会形成循环，保留本地值并在此锁定。
  for (const source of ["src/lib/jd-union.ts", "src/lib/tb-union.ts", "src/lib/pdd-union.ts"]) {
    const platformSource = readSource(source);
    const captured = /const MAX_LINKS = (\d+);/.exec(platformSource);
    assert.ok(captured, `${source} 应保留本地 MAX_LINKS 供测试锁定`);
    assert.equal(Number(captured?.[1]), AFFILIATE_MAX_LINKS, source);
    assert.doesNotMatch(platformSource, /from ["']\.\/affiliate\.ts["']/, `${source} 不能反向依赖`);
  }
});

/* ---------------- 上游任意短链先解回官方页（2026-12-10） ---------------- */

const OURS_CLICK = JSON.stringify({
  jd_union_open_promotion_common_get_response: {
    result: JSON.stringify({
      code: "200",
      data: { clickURL: "https://union.click.jd.com/ours" },
    }),
  },
});

test("上游短链：t.cn / 3.cn 解析回京东活动页后转我方推广链", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  const resolvedUrls: string[] = [];
  const results = await convertAffiliateLinks(
    "好价 https://t.cn/A6abcXyZ 与 https://3.cn/abc123 速冲",
    {
      postId: 11,
      jd: {
        config: JD_CONFIG,
        transport,
        cached: noCache,
        rateLimit: allowAll,
        assertPublic: async () => {},
      },
      pdd: { config: null },
      tb: { config: null },
      resolveShortLink: async (url) => {
        resolvedUrls.push(url);
        return { finalUrl: "https://pro.jd.com/mall/active/AbC_123/index.html" };
      },
    }
  );

  assert.deepEqual(
    resolvedUrls,
    ["https://t.cn/A6abcXyZ", "https://3.cn/abc123"],
    "resolver 收到的是原始短链"
  );
  // parse 层对 3.cn 仍标记 supported:false（既有契约），正文里的 3.cn 保留一条 unresolved 占位；
  // 真正可转的一行来自 inbound 解析出的活动页。
  const converted = results.filter((link) => link.status === "converted");
  assert.equal(converted.length, 1, "两条短链解到同一活动页，归一化后只收一行");
  assert.equal(converted[0]?.provider, "jd");
  assert.equal(converted[0]?.rawUrl, "https://pro.jd.com/mall/active/AbC_123/index.html");
  assert.equal(
    converted[0]?.targetUrl,
    "https://union.click.jd.com/ours",
    "target 必须是我方 clickURL"
  );
  const placeholder = results.find((link) => link.rawUrl === "https://3.cn/abc123");
  assert.equal(placeholder?.status, "unresolved", "parse 层对 3.cn 仍不猜 token");
  assert.equal(seen.length, 1);
});

test("上游短链：解析到主站 SKU 且 sceneId=1 时降级 unresolved，不发网关", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const results = await convertAffiliateLinks("好价 https://t.cn/A6abcXyZ", {
    postId: 12,
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async () => ({ finalUrl: "https://item.jd.com/100207553379.html" }),
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.rawUrl, "https://item.jd.com/100207553379.html");
  assert.equal(results[0]?.status, "unresolved");
  assert.equal(results[0]?.reason, "scene2_required");
  assert.equal(results[0]?.targetUrl, undefined);
  assert.equal(seen.length, 0, "sceneId=1 下主站 SKU 不得发起网关请求");
});

test("上游短链：解析回拼多多官方页且带 goods_sign 后走我方多多进宝直转", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: PDD_PROMO_OK }));
  const finalUrl =
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=123456789&goods_sign=E9_2Rq_LGO1lhaORwvPBBQAyB3mc6lpO_JQqwLZm8fC";
  const results = await convertAffiliateLinks("拼单 https://t.cn/A6pddSh", {
    postId: 13,
    jd: { config: null },
    pdd: {
      config: PDD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    tb: { config: null },
    resolveShortLink: async () => ({ finalUrl }),
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.provider, "pdd");
  assert.equal(results[0]?.rawUrl, finalUrl);
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://p.pinduoduo.com/OurOwn1");
  assert.equal(seen.length, 1, "带 goods_sign 时只调用 promotion");
  assert.equal(new URLSearchParams(seen[0]?.body ?? "").get("type"), PDD_CONFIG.methodPromotion);
});

test("上游短链：解析到非官方页（weibo）时不追加候选、不发网关", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const results = await convertAffiliateLinks("好价 https://t.cn/A6weibo", {
    postId: 14,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async () => ({ finalUrl: "https://weibo.com/x/1" }),
  });

  assert.deepEqual(results, [], "非官方落地页不进转链输入");
  assert.equal(seen.length, 0);
});

test("上游短链：三家未配置时正文短链零解析零请求", async () => {
  await withEnv({}, async () => {
    const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
    let resolverCalls = 0;
    const results = await convertAffiliateLinks(
      "好价 https://t.cn/A6abc 与 https://dwz.cn/xyz123 速冲",
      {
        postId: 15,
        transport,
        resolveShortLink: async () => {
          resolverCalls++;
          return null;
        },
      }
    );
    assert.deepEqual(results, []);
    assert.equal(resolverCalls, 0, "未配置 provider 时不得解析短链");
    assert.equal(seen.length, 0);
  });
});

test("上游短链：单帖 resolver 调用不超过 8（9 条 t.cn 只解析前 8 条）", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const body = Array.from({ length: 9 }, (_, i) => `https://t.cn/A6abc${i}`).join(" ");
  let resolverCalls = 0;
  const results = await convertAffiliateLinks(body, {
    postId: 16,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async () => {
      resolverCalls++;
      return { finalUrl: "https://weibo.com/x/1" };
    },
  });
  assert.ok(resolverCalls <= AFFILIATE_MAX_LINKS, `resolver 调用 ${resolverCalls} 次必须 ≤ 8`);
  assert.deepEqual(results, []);
  assert.equal(seen.length, 0);
});

test("官方落地页形态：商店首页/纯域根排除，京东/淘系/拼多多商品与活动页保留", () => {
  for (const homepage of [
    "https://www.vip.com/",
    "https://www.jd.com/",
    "https://www.jd.com/?cu=true&utm_source=x",
    "https://www.taobao.com/index.html",
    "https://www.tmall.com/",
    "https://www.pinduoduo.com/",
    "https://www.meituan.com/",
  ]) {
    assert.equal(isShopProductOrActivityPage(homepage), false, `商店首页应排除：${homepage}`);
  }
  for (const landing of [
    "https://item.jd.com/100207553379.html",
    "https://item.m.jd.com/product/100207553379.html",
    "https://pro.jd.com/mall/active/ABCDEFGH/index.html",
    "https://pro.m.jd.com/mall/active/2xgcc7tN17DxZvKs7XQchcootw4h/index.html",
    "https://item.taobao.com/item.htm?id=654321987",
    "https://detail.tmall.com/item.htm?id=111222333",
    "https://mobile.yangkeduo.com/goods.html?goods_id=123456789",
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=123456789&goods_sign=SIGN123456",
  ]) {
    assert.equal(isShopProductOrActivityPage(landing), true, `合法落地页应保留：${landing}`);
  }
});

test("上游短链：前 8 条 302 到商店首页不耗尽预算，第 9 条活动页仍解析并转我方推广链", async () => {
  const homepages = [
    "https://www.vip.com/",
    "https://www.jd.com/",
    "https://www.taobao.com/",
    "https://www.tmall.com/",
    "https://www.pinduoduo.com/",
    "https://www.jd.com/?cu=true&utm_source=x",
    "https://www.vip.com/index.html",
    "https://www.meituan.com/",
  ];
  const activity = "https://pro.jd.com/mall/active/ABCDEFGH/index.html";
  const shortLinks = Array.from({ length: 9 }, (_, i) => `https://t.cn/A6home${i}`);
  const resolvedUrls: string[] = [];
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));

  const results = await convertAffiliateLinks(shortLinks.join(" "), {
    postId: 160,
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async (url) => {
      resolvedUrls.push(url);
      const index = shortLinks.indexOf(url);
      return { finalUrl: index < 8 ? homepages[index] : activity };
    },
  });

  assert.equal(
    resolvedUrls.length,
    9,
    "8 条商店首页被计为跳过而不耗尽解析预算，第 9 条也必须进入 resolver"
  );
  assert.equal(resolvedUrls[8], shortLinks[8], "第 9 条短链必须被解析");
  const converted = results.filter((link) => link.status === "converted");
  assert.equal(converted.length, 1, "只有第 9 条活动页产出推广链");
  assert.equal(converted[0]?.rawUrl, activity);
  assert.equal(converted[0]?.provider, "jd");
  assert.equal(converted[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1, "只为活动页打一次网关");
});

test("上游短链：来源站 ?url= wrapper 无网络解包，直接转我方推广链", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  let resolverCalls = 0;
  const results = await convertAffiliateLinks("", {
    postId: 17,
    sourceUrls: ["https://www.cjx8.com/post/9"],
    extraUrls: [
      "https://www.cjx8.com/link/5?url=" +
        encodeURIComponent("https://item.jd.com/100012043978.html"),
    ],
    jd: {
      config: { ...JD_CONFIG, sceneId: "2" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async () => {
      resolverCalls++;
      return null;
    },
  });

  assert.equal(resolverCalls, 0, "wrapper 目标已是官方落地页，不得再调 resolver");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.rawUrl, "https://item.jd.com/100012043978.html");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1);
});

test("union-click.jd.com：isUpstreamAffiliateLink 拦截存量上游链，pickShopLink 不展示", () => {
  assert.equal(isUpstreamAffiliateLink("https://union-click.jd.com/jdc?e=1"), true);
  assert.equal(
    isUpstreamAffiliateLink("https://promo.union-click.jd.com/jdc?e=1"),
    true,
    "子域同样拦截"
  );
  assert.equal(
    isUpstreamAffiliateLink("https://union.click.jd.com/abc"),
    false,
    "无连字符的 union.click.jd.com 是既有测试占位域，不能误伤"
  );
  assert.equal(pickShopLink("好价 https://union-click.jd.com/jdc?e=1"), null);
});

test("上游短链：候选级 1200ms 超时不被整轮 8s 预算覆盖", async () => {
  const { transport } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  let captured: AbortSignal | undefined;
  const started = Date.now();
  await convertAffiliateLinks("https://t.cn/A6candSignal", {
    postId: 991,
    // 显式给足整轮预算：若实现丢弃候选级 signal，mock 收到的 signal 会到 8s 才 abort。
    budgetMs: 8_000,
    jd: {
      config: JD_CONFIG,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async (_url, signal) => {
      captured = signal;
      return null;
    },
  });

  assert.ok(captured, "inbound resolver 必须收到 signal");
  const signal = captured as AbortSignal;
  const abortAt = await new Promise<number | null>((resolve) => {
    if (signal.aborted) {
      resolve(Date.now() - started);
      return;
    }
    // watchdog 同时是 ref'd timer：避免 timeout signal 的 unref timer 让进程提前退出。
    const watchdog = setTimeout(() => resolve(null), 4000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(watchdog);
        resolve(Date.now() - started);
      },
      { once: true }
    );
  });

  assert.notEqual(abortAt, null, "候选级 signal 必须在 ~1200ms 到期，而不是整轮 8s 预算");
  assert.ok(
    (abortAt ?? 0) >= 900 && (abortAt ?? 0) <= 3000,
    `候选级 signal 应在 ~1200ms 到期，实际 ${abortAt}ms`
  );
});

test("统一入口：http 活动页/京粉 detail 带尾部 @Tom 与全角标点，归一化为 https 后完成转链", async () => {
  const activity = "https://pro.jd.com/mall/active/AbC_123/index.html";
  const jingfen = "https://jingfen.jd.com/detail/123456789.html";
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  let resolveCalls = 0;
  const results = await convertAffiliateLinks(
    "活动 http://pro.jd.com/mall/active/AbC_123/index.html@Tom；京粉 http://jingfen.jd.com/detail/123456789.html；",
    {
      postId: 21,
      jd: {
        config: { ...JD_CONFIG, sceneId: "1" },
        transport,
        cached: noCache,
        rateLimit: allowAll,
        assertPublic: async () => {},
        resolveShortLink: async () => {
          resolveCalls += 1;
          return null;
        },
      },
      pdd: { config: null },
      tb: { config: null },
    }
  );

  assert.equal(resolveCalls, 0, "已是最终活动页/京粉 detail，不再发跟随请求");
  assert.deepEqual(
    results.map((r) => ({ rawUrl: r.rawUrl, status: r.status, targetUrl: r.targetUrl })),
    [
      { rawUrl: activity, status: "converted", targetUrl: "https://union.click.jd.com/ours" },
      { rawUrl: jingfen, status: "converted", targetUrl: "https://union.click.jd.com/ours" },
    ]
  );
  assert.equal(seen.length, 2, "两个可转物料各打一次网关");
});

/* 2026-12-16：正文扫描窗口放宽到 64，前 8 个普通链接不能把后面的 3.cn 挤出候选 */
test("上游短链：正文前 8 个普通链接后接 3.cn，仍能解析并转我方推广链", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  const activity = "https://pro.jd.com/mall/active/AbC_123/index.html";
  const normal = Array.from({ length: 8 }, (_, i) => `https://example${i}.com/a`);
  const resolvedUrls: string[] = [];
  const results = await convertAffiliateLinks([...normal, "https://3.cn/abc123"].join(" "), {
    postId: 18,
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    resolveShortLink: async (url) => {
      resolvedUrls.push(url);
      return { finalUrl: activity };
    },
  });

  assert.ok(resolvedUrls.includes("https://3.cn/abc123"), "第 9 条 3.cn 必须进入 resolver 候选");
  assert.deepEqual(resolvedUrls, ["https://3.cn/abc123"], "普通链接不得触发 resolver");
  const converted = results.filter((link) => link.status === "converted");
  assert.equal(converted.length, 1);
  assert.equal(converted[0]?.provider, "jd");
  assert.equal(converted[0]?.rawUrl, activity);
  assert.equal(converted[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1, "只为我方活动页打一次网关");
});

/* ---------------- 淘宝本机限流等槽（TB-01） ---------------- */

test("淘宝：convertOne 本机限流等一个槽位后成功，网关只请求一次", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_material_optional_response: {
        result_list: { map_data: [{ click_url: "https://s.click.taobao.com/waited" }] },
      },
    }),
  }));
  let limitCalls = 0;
  const rateLimit = () => {
    limitCalls++;
    return limitCalls <= 2
      ? { ok: false, remaining: 0, retryAfter: 1 }
      : { ok: true, remaining: 99, retryAfter: 0 };
  };
  const start = Date.now();
  const results = await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
    config: { ...TB_CONFIG, qps: 2, timeoutMs: 500 },
    transport,
    cached: noCache,
    rateLimit,
  });
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://s.click.taobao.com/waited");
  assert.equal(limitCalls, 3, "等槽轮询直到 rateLimit 返回 ok");
  assert.equal(seen.length, 1, "等待只轮询本机令牌桶，不增加真实网关请求");
  assert.ok(Date.now() - start >= 25, "确实等待了槽位");
});

test("淘宝万能转链：sendGeneralBatch 本机限流等一个槽位后成功", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_general_link_convert_response: {
        data: {
          material_url_list: {
            material_url_list: [
              {
                input_material_url: "https://s.click.taobao.com/t?e=abc",
                link_info_dto: { cps_short_url: "https://s.click.taobao.com/waited" },
              },
            ],
          },
        },
      },
    }),
  }));
  let limitCalls = 0;
  const rateLimit = () => {
    limitCalls++;
    return limitCalls <= 2
      ? { ok: false, remaining: 0, retryAfter: 1 }
      : { ok: true, remaining: 99, retryAfter: 0 };
  };
  const results = await convertTbLinks("https://s.click.taobao.com/t?e=abc", {
    config: { ...TB_GENERAL_CONFIG, qps: 2, timeoutMs: 500 },
    transport,
    cached: noCache,
    rateLimit,
  });
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, "https://s.click.taobao.com/waited");
  assert.equal(limitCalls, 3);
  assert.equal(seen.length, 1);
});

test("淘宝：rateLimit 始终失败时有界超时，两条路径都不发网关", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({
      tbk_dg_material_optional_response: {
        result_list: { map_data: [{ click_url: "https://s.click.taobao.com/should-not-use" }] },
      },
      tbk_dg_general_link_convert_response: {
        data: { material_url_list: { material_url_list: [] } },
      },
    }),
  }));
  let limitCalls = 0;
  const rateLimit = () => {
    limitCalls++;
    return { ok: false, remaining: 0, retryAfter: 1 };
  };
  const start = Date.now();
  const legacy = await convertTbLinks("https://item.taobao.com/item.htm?id=654321987", {
    config: { ...TB_CONFIG, qps: 2, timeoutMs: 100 },
    transport,
    cached: noCache,
    rateLimit,
  });
  const general = await convertTbLinks("https://s.click.taobao.com/t?e=abc", {
    config: { ...TB_GENERAL_CONFIG, qps: 2, timeoutMs: 100 },
    transport,
    cached: noCache,
    rateLimit,
  });
  const elapsed = Date.now() - start;
  assert.equal(legacy[0]?.status, "failed");
  assert.equal(general[0]?.status, "failed");
  assert.equal(seen.length, 0, "限流超时不得发网关请求");
  assert.ok(limitCalls >= 2 && limitCalls <= 10, `限流轮询次数应有界（实际 ${limitCalls}）`);
  assert.ok(elapsed < 1_000, `等待应有界（实际 ${elapsed}ms）`);
});

test("淘宝：waitTbUnionSlot 上限 min(1000ms, timeoutMs)、间隔 25-50ms、qps<=0 直接失败", async () => {
  let clock = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
  };
  let calls = 0;
  const neverOk: typeof allowAll = () => {
    calls++;
    return { ok: false, remaining: 0, retryAfter: 1 };
  };
  const ok = await waitTbUnionSlot(
    neverOk,
    { ...TB_CONFIG, qps: 2, timeoutMs: 100 },
    sleep,
    () => clock
  );
  assert.equal(ok, false);
  assert.ok(clock <= 100, `等待总时长不超过 min(1000ms, timeoutMs)（实际 ${clock}ms）`);
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms >= 25 && ms <= 50));
  assert.ok(calls >= 2);

  let cappedClock = 0;
  const cappedSleep = async (ms: number) => {
    cappedClock += ms;
  };
  await waitTbUnionSlot(
    neverOk,
    { ...TB_CONFIG, qps: 2, timeoutMs: 60_000 },
    cappedSleep,
    () => cappedClock
  );
  assert.ok(cappedClock <= 1_000, `timeoutMs 很大时仍封顶 1000ms（实际 ${cappedClock}ms）`);

  let zeroCalls = 0;
  const qpsZero = await waitTbUnionSlot(
    () => {
      zeroCalls++;
      return allowAll();
    },
    { ...TB_CONFIG, qps: 0 },
    sleep,
    () => clock
  );
  assert.equal(qpsZero, false);
  assert.equal(zeroCalls, 0, "qps<=0 直接失败，不调用 rateLimit");
});

/* ---------------- 淘宝抓页信号联动与解码上限（deadline 实证） ---------------- */

/** 受控抓页桩：不触网，只等注入 signal 取消后返回 null，并记录取消时刻 */
function controlledTbFetcher() {
  let captured: AbortSignal | undefined;
  let abortDelayMs: number | null = null;
  const started = Date.now();
  const fetchHtml = async (_url: string, signal: AbortSignal) => {
    captured = signal;
    if (signal.aborted) {
      abortDelayMs = Date.now() - started;
      return null;
    }
    await new Promise<void>((resolve) => {
      const watchdog = setTimeout(resolve, 2_000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(watchdog);
          resolve();
        },
        { once: true }
      );
    });
    abortDelayMs = Date.now() - started;
    return null;
  };
  return {
    fetchHtml,
    get signal() {
      return captured;
    },
    get abortDelayMs() {
      return abortDelayMs;
    },
  };
}

test("淘宝抓页：整轮 deadline 到点取消 fetchHtml，不被 config.timeoutMs 覆盖且零真实网络", async () => {
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const page = controlledTbFetcher();
  const started = Date.now();
  const results = await convertAffiliateLinks("https://m.tb.cn/h.controlled", {
    postId: 992,
    budgetMs: 150,
    jd: { config: null },
    pdd: { config: null },
    tb: {
      config: { ...TB_GENERAL_CONFIG, timeoutMs: 5_000 },
      fetchHtml: page.fetchHtml,
      transport,
      cached: noCache,
      rateLimit: allowAll,
    },
  });
  assert.ok(page.signal, "抓页必须收到受控 signal");
  assert.equal(page.signal?.aborted, true, "预算到点后抓页 signal 必须取消");
  assert.ok(
    (page.abortDelayMs ?? Infinity) < 1_200,
    `抓页应在整轮预算内取消，实际 ${page.abortDelayMs}ms（config.timeoutMs=5000）`
  );
  assert.equal(seen.length, 0, "预算内未抓到目标，不得发网关请求");
  assert.equal(
    results.some((r) => r.status === "converted"),
    false
  );
  assert.ok(Date.now() - started < 1_500, "整轮必须快速返回");
});

test("淘宝抓页：注入的整轮 deadline signal 与 config.timeoutMs 组合，先到点者取消", async () => {
  const controller = new AbortController();
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const page = controlledTbFetcher();
  const timer = setTimeout(() => controller.abort(new Error("round-deadline")), 80);
  try {
    const results = await convertTbLinks("https://m.tb.cn/h.signal", {
      config: { ...TB_GENERAL_CONFIG, timeoutMs: 5_000 },
      fetchHtml: page.fetchHtml,
      transport,
      cached: noCache,
      rateLimit: allowAll,
      signal: controller.signal,
    });
    assert.ok(page.signal, "抓页必须收到组合 signal");
    assert.equal(page.signal?.aborted, true, "整轮 deadline 到点必须取消抓页");
    assert.equal(
      (page.signal?.reason as Error | undefined)?.message,
      "round-deadline",
      "取消原因应来自整轮 deadline"
    );
    assert.ok(
      (page.abortDelayMs ?? Infinity) < 1_000,
      `应在 ~80ms 取消，实际 ${page.abortDelayMs}ms`
    );
    assert.equal(seen.length, 0, "未抓到目标时不得发网关请求");
    assert.equal(results[0]?.status, "unresolved");
  } finally {
    clearTimeout(timer);
  }
});

test("淘宝抓页：config.timeoutMs 先于宽松整轮 deadline 到点时按单跳上限取消", async () => {
  const controller = new AbortController();
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: "{}" }));
  const page = controlledTbFetcher();
  const results = await convertTbLinks("https://m.tb.cn/h.hop", {
    config: { ...TB_GENERAL_CONFIG, timeoutMs: 120 },
    fetchHtml: page.fetchHtml,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    signal: controller.signal,
  });
  assert.ok(page.signal?.aborted, "config.timeoutMs 到点必须取消抓页");
  assert.ok(
    (page.abortDelayMs ?? Infinity) < 1_000,
    `应在 ~120ms 取消，实际 ${page.abortDelayMs}ms`
  );
  assert.equal(seen.length, 0, "不得发网关请求");
  assert.equal(results[0]?.status, "unresolved");
  controller.abort();
});

test("淘宝抓页：HTML 解码窗口与 read-text.ts 2MB 上限一致，400KB 后目标仍可抽取", () => {
  const material = "https://s.click.taobao.com/t?e=after400k";
  const html = "x".repeat(400_000) + `<script>var u = "${material}";</script>`;
  assert.deepEqual(extractTbTargetFromHtml(html), { kind: "material", value: material });
  const source = readSource("src/lib/tb-union.ts");
  assert.match(source, /MAX_TEXT_BYTES/);
  assert.doesNotMatch(source, /\.slice\(0,\s*400_000\)/);
});

/* ---------------- P1-3 / P2-1 / P2-2：归一化去重与微博落地闸门 ---------------- */

test("归一化去重：8 条同 SKU utm/spm 变体不挤占 MAX_LINKS，第 9 条可转活动页仍被转", async () => {
  const { affiliateExtraUrls } = await import("../src/lib/affiliate.ts");
  const skuVariants = Array.from(
    { length: 8 },
    (_, i) => `https://item.jd.com/100012043978.html?utm_source=v${i}&spm=s${i}`
  );
  const activity = "https://pro.jd.com/mall/active/AbC_123/index.html";
  assert.equal(
    affiliateExtraUrls([...skuVariants, activity]).length,
    2,
    "extras 自身必须按归一化键去重，8 条同 SKU 只留 1 条"
  );

  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  const results = await convertAffiliateLinks("", {
    postId: 31,
    extraUrls: [...skuVariants, activity],
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
  });

  const converted = results.filter((link) => link.status === "converted");
  assert.equal(converted.length, 1, "活动页必须被转，且无重复候选");
  assert.equal(converted[0]?.rawUrl, activity);
  assert.equal(converted[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1, "只为活动页打一次网关");
  const skuRows = results.filter((link) =>
    link.rawUrl.startsWith("https://item.jd.com/100012043978.html")
  );
  assert.equal(skuRows.length, 1, "8 条同 SKU utm 变体只能产生 1 条候选");
  assert.equal(skuRows[0]?.reason, "scene2_required");
});

function weiboShopStubs(landing: string) {
  const shopRaw = "https://shop.sc.weibo.com/h5/goods/index?iid=123456";
  const jdc = "https://union-click.jd.com/jdc?e=1";
  const jda = "https://union-click.jd.com/jda?e=1";
  return {
    shopRaw,
    fetchNoRedirect: async (url: string) => {
      if (url === shopRaw) return { status: 302, location: jdc };
      if (url === jda) return { status: 302, location: landing };
      return { status: 404 };
    },
    fetchText: async (url: string) =>
      url === jdc ? { status: 200, text: `var hrl = '${jda}';` } : { status: 404, text: "" },
  };
}

test("微博落地合并：商城链与正文 permalink 落同一归一化 landing 时保留商城 raw_url 映射", async () => {
  const shopLanding = "https://pro.jd.com/mall/active/AbC_123/index.html?spm=shop";
  const postLanding = "https://pro.jd.com/mall/active/AbC_123/index.html?spm=post";
  const shop = weiboShopStubs(shopLanding);
  const permalink = "https://weibo.com/123456789/AbCdEfGhI";
  const ssr = JSON.stringify({
    status: {
      text: '好价 <a href="https://t.cn/short1">抢</a>',
      user: { id: 123456789 },
      bid: "AbCdEfGhI",
    },
  });
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));

  const results = await convertAffiliateLinks(`${shop.shopRaw} ${permalink}`, {
    postId: 32,
    jd: {
      config: { ...JD_CONFIG, sceneId: "1" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    weiboShop: { fetchNoRedirect: shop.fetchNoRedirect, fetchText: shop.fetchText },
    weiboPost: {
      fetchText: async (url) =>
        url === permalink
          ? { status: 200, text: `$render_data = [${ssr}];` }
          : { status: 404, text: "" },
      resolve: async (url) => (url === "https://t.cn/short1" ? postLanding : null),
    },
  });

  const converted = results.filter((link) => link.status === "converted");
  assert.equal(converted.length, 1, "同一归一化 landing 只转一次");
  assert.equal(converted[0]?.rawUrl, shop.shopRaw, "商城原链映射不能被同落地 permalink 静默覆盖");
  assert.equal(converted[0]?.targetUrl, "https://union.click.jd.com/ours");
  assert.equal(seen.length, 1);
  const materialId = JSON.parse(
    new URLSearchParams(seen[0]?.body ?? "").get("360buy_param_json") ?? "{}"
  ) as { promotionCodeReq: { materialId: string } };
  assert.equal(
    materialId.promotionCodeReq.materialId,
    "https://pro.jd.com/mall/active/AbC_123/index.html",
    "spm 等归因参数不得进入转链物料"
  );
});

test("微博商城落地闸门：item.m.jd.com/product/<数字> 解不出物料 ID 时拒收且不发网关", async () => {
  const shop = weiboShopStubs("https://item.m.jd.com/product/100207553379");
  const { transport, seen } = recordingTransport(() => ({ status: 200, text: OURS_CLICK }));
  const results = await convertAffiliateLinks(shop.shopRaw, {
    postId: 33,
    jd: {
      config: { ...JD_CONFIG, sceneId: "2" },
      transport,
      cached: noCache,
      rateLimit: allowAll,
      assertPublic: async () => {},
    },
    pdd: { config: null },
    tb: { config: null },
    weiboShop: { fetchNoRedirect: shop.fetchNoRedirect, fetchText: shop.fetchText },
  });

  assert.match(
    readSource("src/lib/affiliate.ts"),
    /resolved\.kind === "jd-other" \|\| !extractJdMaterialId\(resolved\.landing\)/,
    "微博商城落地候选必须显式收口到 extractJdMaterialId 可执行判据"
  );
  assert.deepEqual(results, [], "非 extractJdMaterialId 可转形态的落地页不得进入候选");
  assert.equal(seen.length, 0, "不得为不可转落地页打网关");
});
