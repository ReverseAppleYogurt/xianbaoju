/**
 * autolink（无商品购买链接帖兜底挂拼多多推广链）判据逐条回归测试。
 *
 * 覆盖：
 * - 双开关（AUTOLINK_ENABLED / AUTOLINK_PDD_ENABLED）与 PDD 凭据前置，关闭=零请求；
 * - 标题价格模式、活动词黑名单、标题分词与关键词构造；
 * - 候选闸门：token 全命中/部分命中、价差 ≤30% 边界、多候选 skip、唯一候选挂链；
 * - target_url 守卫（host/pid/goods_sign）与 canonical raw_url；
 * - 写库链路（affiliate-store 收口）：幂等（重跑不再插）、已有 pdd 行/商品域 raw 链不触发。
 *
 * 隔离方式与 queries.test.ts 一致：DB_PATH 指向 os.tmpdir() 独立库，不写真实库；
 * 网关用注入 transport mock，全程不联网。env 改动全部在用例内恢复。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import {
  AUTOLINK_BLOCKLIST_WORDS,
  autolinkGate,
  autolinkPdd,
  candidateMatchesTokens,
  evaluateAutolink,
  extractPostPrice,
  extractTitleTokens,
  goodsPageUrl,
  isPddPromotionTarget,
  isProductDomainRawUrl,
  priceWithinTolerance,
  readAutolinkConfig,
} from "../src/lib/autolink.ts";
import type { AutolinkCandidate, AutolinkConfig } from "../src/lib/autolink.ts";
import type { PddDiagnostic, PddUnionConfig } from "../src/lib/pdd-union.ts";
import type { Transport, TransportRequest } from "../src/lib/jd-union.ts";

type DbModule = typeof import("../src/lib/db.ts");
type AffiliateStoreModule = typeof import("../src/lib/affiliate-store.ts");

// affiliate-store → db.ts 的相对 import 不带扩展名，测试进程补 .ts 解析钩子
register("./support/loader.mjs", import.meta.url);

/* ---------------- 测试配置与网关 mock ---------------- */

const PDD_CONFIG: PddUnionConfig = {
  clientId: "test-client",
  clientSecret: "test-secret",
  pid: "12345_67890",
  apiUrl: "https://gw-api.pinduoduo.com/api/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  methodKeyword: "pdd.ddk.goods.search",
  timeoutMs: 3000,
  // 测试里并发请求少，放宽 qps 避免等槽
  qps: 50,
  cacheTtlMs: 600_000,
};

const PROMO_URL = `https://mobile.yangkeduo.com/goods2.html?goods_sign=SIGNTEST&pid=${PDD_CONFIG.pid}&custom_parameters=${encodeURIComponent(
  JSON.stringify({ uid: "xianbaoju" })
)}`;

function goods(over: Partial<AutolinkCandidate> = {}): AutolinkCandidate {
  return {
    goodsId: over.goodsId ?? "1234567890",
    goodsSign: over.goodsSign ?? null,
    goodsName: over.goodsName ?? "",
    priceYuan: over.priceYuan ?? null,
  };
}

type GatewayCall = { type: string; body: URLSearchParams };

function pddGateway(opts: { goods?: AutolinkCandidate[]; promotionUrl?: string } = {}) {
  const calls: GatewayCall[] = [];
  const transport: Transport = async (req: TransportRequest) => {
    const body = new URLSearchParams(req.body);
    const type = body.get("type") ?? "";
    calls.push({ type, body });
    if (type === "pdd.ddk.goods.search") {
      return {
        status: 200,
        text: JSON.stringify({
          goods_search_response: {
            goods_list: (opts.goods ?? []).map((g) => ({
              goods_id: Number(g.goodsId ?? 0),
              goods_sign: g.goodsSign,
              goods_name: g.goodsName,
              min_group_price: Math.round((g.priceYuan ?? 0) * 100),
              sales_tip: "已售1万",
            })),
          },
        }),
      };
    }
    if (type === "pdd.ddk.goods.promotion.url.generate") {
      return {
        status: 200,
        text: JSON.stringify({
          pdd_ddk_goods_promotion_url_generate_response: {
            goods_promotion_url_generate_response: {
              url_list: [{ short_url: opts.promotionUrl ?? PROMO_URL }],
            },
          },
        }),
      };
    }
    return { status: 200, text: "{}" };
  };
  return { calls, transport };
}

const CONFIG_ON: AutolinkConfig = { pdd: PDD_CONFIG };

/** AutolinkDecision → skip 原因（link 时空串），方便整体 deepEqual 断言 */
function skipReasonOf(d: ReturnType<typeof evaluateAutolink>): string {
  return d.action === "skip" ? d.reason : "";
}

/** 测试专用绕过 in-flight TTL 缓存：600s 缓存会串味（同关键词/同 goods_sign 跨用例命中） */
const noCache = async <T>(_key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> => fn();

/** before() 之后、DB 用例依赖的启用态 env（纯函数用例临时改 env 后必须恢复到这个状态） */
function setAutolinkEnvOn(): void {
  process.env.AUTOLINK_ENABLED = "1";
  process.env.AUTOLINK_PDD_ENABLED = "1";
  process.env.PDD_UNION_ENABLED = "1";
  process.env.PDD_UNION_CLIENT_ID = PDD_CONFIG.clientId;
  process.env.PDD_UNION_CLIENT_SECRET = PDD_CONFIG.clientSecret;
  process.env.PDD_UNION_PID = PDD_CONFIG.pid;
  process.env.PDD_UNION_QPS = "50";
}

/* ---------------- 纯函数：开关 ---------------- */

test("开关默认关闭：未设 env 时 readAutolinkConfig 返回 null（零请求零写库）", () => {
  for (const key of [
    "AUTOLINK_ENABLED",
    "AUTOLINK_PDD_ENABLED",
    "PDD_UNION_ENABLED",
    "PDD_UNION_CLIENT_ID",
    "PDD_UNION_CLIENT_SECRET",
    "PDD_UNION_PID",
  ]) {
    delete process.env[key];
  }
  try {
    assert.equal(readAutolinkConfig(), null);
    // 只有总开关：仍关闭
    process.env.AUTOLINK_ENABLED = "1";
    assert.equal(readAutolinkConfig(), null);
    // 双开关都有但 PDD 凭据缺失：仍关闭（不读到一半配置就发请求）
    process.env.AUTOLINK_PDD_ENABLED = "1";
    process.env.PDD_UNION_ENABLED = "1";
    process.env.PDD_UNION_PID = PDD_CONFIG.pid;
    assert.equal(readAutolinkConfig(), null);
    process.env.PDD_UNION_CLIENT_ID = PDD_CONFIG.clientId;
    process.env.PDD_UNION_CLIENT_SECRET = PDD_CONFIG.clientSecret;
    const cfg = readAutolinkConfig();
    assert.ok(cfg, "双开关 + 三凭据齐全应当启用");
    assert.equal(cfg.pdd.pid, PDD_CONFIG.pid);
    // 值不是严格 "1" 一律禁用
    process.env.AUTOLINK_ENABLED = "true";
    assert.equal(readAutolinkConfig(), null);
  } finally {
    // 恢复到 before() 建立的启用态：后续 DB 用例依赖这些 env
    setAutolinkEnvOn();
  }
});

/* ---------------- 纯函数：标题门槛 ---------------- */

test("价格模式：能从标题/content 首行抽出价格数字，无价不触发", () => {
  assert.equal(extractPostPrice("小米蓝牙耳机 19.9元 限时特惠"), 19.9);
  assert.equal(extractPostPrice("到手价119.9元 包邮"), 119.9);
  assert.equal(extractPostPrice("【9.9元】白菜价"), 9.9);
  assert.equal(extractPostPrice("10元3件的小夜灯"), 10);
  assert.equal(extractPostPrice("免费领取"), null);
  assert.equal(extractPostPrice(""), null);

  // 标题没价但 content 首行有价：按口径可触发
  const gate = autolinkGate({ title: "小夜灯补光神器", content: "仅5元\n手慢无" });
  assert.ok(gate.pass);
  assert.equal(gate.postPrice, 5);

  const noPrice = autolinkGate({ title: "免费领好物", content: "速度来" });
  assert.deepEqual(
    { pass: noPrice.pass, reason: noPrice.reason },
    {
      pass: false,
      reason: "no_price",
    }
  );
});

test("活动词黑名单：词表逐词命中即不触发", () => {
  for (const word of AUTOLINK_BLOCKLIST_WORDS) {
    assert.equal(
      evaluateAutolink({
        title: `${word}福利 5元 奖品`,
        candidates: [goods({ goodsName: "福利 奖品", priceYuan: 5, goodsSign: "S", goodsId: "1" })],
      }).action,
      "skip",
      `黑名单词「${word}」命中应当 skip`
    );
  }
  // 黑名单词在 content 首行同样拦截
  assert.equal(autolinkGate({ title: "好物 5元", content: "点我抽奖" }).reason, "blocklist");
});

test("关键词构造：标题去价格串与标点后的 token 序列", () => {
  assert.deepEqual(extractTitleTokens("小米蓝牙耳机 19.9元 限时特惠！"), [
    "小米蓝牙耳机",
    "限时特惠",
  ]);
  assert.deepEqual(extractTitleTokens("iPhone15 Pro 保护壳 5元"), ["iPhone15", "Pro", "保护壳"]);
  // 单字 token 丢弃
  assert.deepEqual(extractTitleTokens("我 5元 买"), []);
  // 价格串本身不进 token
  const tokens = extractTitleTokens("键盘 19.9元");
  assert.ok(!tokens.some((t) => t.includes("19") || t.includes("9")));
});

test("候选闸门：token 全命中 vs 部分命中", () => {
  const tokens = extractTitleTokens("小米蓝牙耳机 19.9元 限时特惠");
  assert.equal(candidateMatchesTokens(tokens, "小米蓝牙耳机 无线运动 限时特惠 双耳入耳式"), true);
  assert.equal(candidateMatchesTokens(tokens, "小米蓝牙耳机 无线运动 双耳入耳式"), false);
  // 拉丁大小写不敏感
  assert.equal(candidateMatchesTokens(["iPhone15"], "iphone15 手机壳"), true);
});

test("价格闸门：|现价-帖价|/帖价 ≤ 30%，边界含 30%，价抽不出不通过", () => {
  assert.equal(priceWithinTolerance(13, 10), true, "恰好 30% 应当通过");
  assert.equal(priceWithinTolerance(13.1, 10), false, "31% 超差");
  assert.equal(priceWithinTolerance(7, 10), true, "低 30% 同样允许");
  assert.equal(priceWithinTolerance(6.9, 10), false);
  assert.equal(priceWithinTolerance(null, 10), false);
  assert.equal(priceWithinTolerance(0, 10), false);

  // 帖内抽不出价格 → 不触发（与标题门槛呼应）
  const decision = evaluateAutolink({
    title: "免费送蓝牙耳机",
    candidates: [goods({ goodsName: "蓝牙耳机", priceYuan: 1 })],
  });
  assert.equal(decision.action, "skip");
});

test("多候选 skip：通过全部闸门的候选必须唯一", () => {
  const candidates = [
    goods({
      goodsName: "小米蓝牙耳机 限时特惠 双耳",
      priceYuan: 19.5,
      goodsSign: "AAA",
      goodsId: "1",
    }),
    goods({
      goodsName: "小米蓝牙耳机 限时特惠 运动版",
      priceYuan: 19.9,
      goodsSign: "BBB",
      goodsId: "2",
    }),
  ];
  const decision = evaluateAutolink({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    candidates,
  });
  assert.deepEqual(
    { action: decision.action, reason: skipReasonOf(decision) },
    {
      action: "skip",
      reason: "ambiguous_candidates",
    }
  );

  // 零候选同样 skip
  const none = evaluateAutolink({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    candidates: [],
  });
  assert.deepEqual(
    { action: none.action, reason: skipReasonOf(none) },
    {
      action: "skip",
      reason: "no_candidate",
    }
  );
});

test("唯一候选挂链：canonical 商品页 + 缺 goods_id/goods_sign 淘汰", () => {
  const ok = evaluateAutolink({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    candidates: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "S1",
        goodsId: "42",
      }),
    ],
  });
  assert.equal(ok.action, "link");
  if (ok.action === "link") {
    assert.equal(ok.keyword, "小米蓝牙耳机 限时特惠");
    assert.equal(ok.rawUrl, "https://mobile.yangkeduo.com/goods.html?goods_id=42&goods_sign=S1");
    assert.equal(goodsPageUrl(ok.candidate), ok.rawUrl);
  }

  const noIdentity = evaluateAutolink({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    candidates: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: null,
        goodsId: "42",
      }),
    ],
  });
  assert.deepEqual(
    { action: noIdentity.action, reason: skipReasonOf(noIdentity) },
    {
      action: "skip",
      reason: "missing_goods_identity",
    }
  );
});

test("守卫与商品域判定：target host/pid/goods_sign；raw 商品域清单", () => {
  assert.equal(isPddPromotionTarget(PROMO_URL), true);
  assert.equal(
    isPddPromotionTarget("https://p.pinduoduo.com/goods.html?pid=1&goods_sign=S"),
    false,
    "host 必须 mobile.yangkeduo.com"
  );
  assert.equal(
    isPddPromotionTarget("https://mobile.yangkeduo.com/goods.html?goods_sign=S"),
    false,
    "缺 pid"
  );
  assert.equal(
    isPddPromotionTarget("https://mobile.yangkeduo.com/goods.html?pid=1"),
    false,
    "缺 goods_sign"
  );
  assert.equal(isPddPromotionTarget("not a url"), false);

  assert.equal(isProductDomainRawUrl("https://item.jd.com/100012043978.html"), true);
  assert.equal(isProductDomainRawUrl("https://detail.tmall.com/item.htm?id=1"), true);
  assert.equal(isProductDomainRawUrl("https://mobile.yangkeduo.com/goods.html?goods_id=1"), true);
  assert.equal(isProductDomainRawUrl("https://mobile.pinduoduo.com/x"), true);
  assert.equal(isProductDomainRawUrl("https://uland.taobao.com/coupon"), true);
  assert.equal(isProductDomainRawUrl("https://example.com/goods.html"), false);
  assert.equal(isProductDomainRawUrl("not a url"), false);
});

/* ---------------- 编排层：搜索 + 转链 + 守卫 ---------------- */

test("autolinkPdd：开关关闭零请求", async () => {
  const gw = pddGateway();
  const outcome = await autolinkPdd({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    config: null,
    quiet: true,
  });
  assert.deepEqual(
    { link: outcome.link, reason: outcome.reason },
    { link: null, reason: "disabled" }
  );
  assert.equal(gw.calls.length, 0);
});

test("autolinkPdd：唯一候选现场生链成功，搜索请求为顶层参数（无 param_json）", async () => {
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 无线运动 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "SEARCHSIGN",
        goodsId: "777",
      }),
    ],
    promotionUrl: PROMO_URL,
  });
  const outcome = await autolinkPdd({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    config: CONFIG_ON,
    quiet: true,
    pdd: { transport: gw.transport, cached: noCache },
  });
  assert.ok(outcome.link, `应当挂链成功：reason=${outcome.reason}`);
  assert.equal(
    outcome.link.rawUrl,
    "https://mobile.yangkeduo.com/goods.html?goods_id=777&goods_sign=SEARCHSIGN"
  );
  assert.equal(outcome.link.targetUrl, PROMO_URL);

  const searchCall = gw.calls.find((c) => c.type === "pdd.ddk.goods.search");
  assert.ok(searchCall, "应当发起一次 keyword 搜索");
  assert.equal(searchCall.body.get("pid"), PDD_CONFIG.pid);
  assert.equal(searchCall.body.get("keyword"), "小米蓝牙耳机 限时特惠");
  assert.equal(searchCall.body.get("page"), "1");
  assert.equal(searchCall.body.get("page_size"), "10");
  assert.ok(searchCall.body.get("custom_parameters")?.includes("xianbaoju"));
  assert.equal(searchCall.body.has("param_json"), false, "keyword 搜索必须是顶层参数");
  assert.ok(
    gw.calls.some((c) => c.type === "pdd.ddk.goods.promotion.url.generate"),
    "应当现场生推广链"
  );
});

test("autolinkPdd：搜索多候选 skip（不生链）；target 不过守卫 skip", async () => {
  const ambiguous = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19.5,
        goodsSign: "A10000",
        goodsId: "1",
      }),
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 运动版",
        priceYuan: 19.9,
        goodsSign: "B20000",
        goodsId: "2",
      }),
    ],
  });
  const out1 = await autolinkPdd({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    config: CONFIG_ON,
    quiet: true,
    pdd: { transport: ambiguous.transport, cached: noCache },
  });
  assert.deepEqual(
    { link: out1.link, reason: out1.reason },
    { link: null, reason: "ambiguous_candidates" }
  );
  assert.equal(
    ambiguous.calls.filter((c) => c.type === "pdd.ddk.goods.promotion.url.generate").length,
    0,
    "多候选不得发起生链请求"
  );

  const badTarget = pddGateway({
    goods: [
      goods({ goodsName: "小夜灯 补光 台灯", priceYuan: 5, goodsSign: "C30000", goodsId: "3" }),
    ],
    promotionUrl: "https://p.pinduoduo.com/fake?pid=1&goods_sign=C3",
  });
  const out2 = await autolinkPdd({
    title: "小夜灯 5元 补光",
    config: CONFIG_ON,
    quiet: true,
    pdd: { transport: badTarget.transport, cached: noCache },
  });
  assert.deepEqual(
    { link: out2.link, reason: out2.reason },
    { link: null, reason: "target_rejected" }
  );
});

test("autolinkPdd：deadline 到点不再发新请求", async () => {
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "D40000",
        goodsId: "4",
      }),
    ],
  });
  const outcome = await autolinkPdd({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    config: CONFIG_ON,
    quiet: true,
    pdd: { transport: gw.transport, cached: noCache },
    deadline: Date.now() - 1,
  });
  assert.deepEqual(
    { link: outcome.link, reason: outcome.reason },
    { link: null, reason: "no_candidate" }
  );
  assert.equal(gw.calls.length, 0, "预算已耗尽不得发任何网关请求");
});

test("autolinkPdd：真实 cached() 下关键词搜索 50001/40009 不固化空候选，第二次仍发请求", async () => {
  const { invalidateCache } = await import("../src/lib/cache.ts");
  invalidateCache("pddunion");
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 无线运动 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "CACHEOK1",
        goodsId: "801",
      }),
    ],
  });
  const diagnostics: PddDiagnostic[] = [];
  let searchAttempts = 0;
  const transport: Transport = async (req) => {
    const type = new URLSearchParams(req.body).get("type") ?? "";
    if (type === "pdd.ddk.goods.search" && searchAttempts === 0) {
      searchAttempts += 1;
      return {
        status: 200,
        text: JSON.stringify({
          error_response: { error_code: 50001, sub_code: "40009", sub_msg: "参数错误" },
        }),
      };
    }
    return gw.transport(req);
  };
  const run = () =>
    autolinkPdd({
      title: "小米蓝牙耳机 19.9元 限时特惠",
      config: CONFIG_ON,
      quiet: true,
      pdd: { transport, onDiagnostic: (info) => diagnostics.push(info) },
    });

  const first = await run();
  assert.equal(first.link, null);
  assert.equal(first.reason, "no_candidate");
  assert.equal(
    gw.calls.filter((c) => c.type === "pdd.ddk.goods.search").length,
    0,
    "失败搜索不得进入真实 cached()，否则下次被假空数组挡住"
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.stage, "keyword_search");
  assert.equal(diagnostics[0]?.errorCode, "50001");
  assert.equal(diagnostics[0]?.subCode, "40009");

  const second = await run();
  assert.ok(second.link, `第二次应挂链成功：reason=${second.reason}`);
  assert.equal(
    gw.calls.filter((c) => c.type === "pdd.ddk.goods.search").length,
    1,
    "第二次必须真的发搜索请求并返回非空候选"
  );
  assert.equal(diagnostics.length, 1, "第二次不应再报同一诊断");
});

test("autolinkPdd：deadline 剩余预算压进 req.signal，不被 config.timeoutMs 吞掉", async () => {
  const started = Date.now();
  let abortDelayMs: number | null = null;
  let promotionSignal: AbortSignal | undefined;
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "DEADLINE1",
        goodsId: "401",
      }),
    ],
  });
  const transport: Transport = async (req) => {
    const type = new URLSearchParams(req.body).get("type") ?? "";
    if (type === "pdd.ddk.goods.promotion.url.generate") {
      promotionSignal = req.signal;
      if (req.signal.aborted) {
        abortDelayMs = Date.now() - started;
        return { status: 0, text: "" };
      }
      await new Promise<void>((resolve) => {
        const watchdog = setTimeout(resolve, 1_500);
        req.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(watchdog);
            resolve();
          },
          { once: true }
        );
      });
      abortDelayMs = Date.now() - started;
      return { status: 0, text: "" };
    }
    return gw.transport(req);
  };
  const outcome = await autolinkPdd({
    title: "小米蓝牙耳机 19.9元 限时特惠",
    config: { pdd: { ...PDD_CONFIG, timeoutMs: 5_000 } },
    quiet: true,
    pdd: { transport, cached: noCache },
    deadline: Date.now() + 120,
  });
  assert.ok(promotionSignal, "promotion transport 必须收到 signal");
  assert.equal(promotionSignal.aborted, true, "deadline 剩余预算到点必须取消请求");
  assert.notEqual(abortDelayMs, null, "signal 必须真实触发 abort");
  assert.ok(
    (abortDelayMs ?? Infinity) < 1_000,
    `应在 ~300ms 取消而非等 config.timeoutMs=5000，实际 ${abortDelayMs}ms`
  );
  assert.equal(outcome.link, null);
});

/* ---------------- 写库链路（affiliate-store 收口） ---------------- */

const TMP_DIR = path.join(os.tmpdir(), `zhxb-autolink-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let store: AffiliateStoreModule;
let channelId = 0;
let seq = 0;

const ENV_KEYS = [
  "AUTOLINK_ENABLED",
  "AUTOLINK_PDD_ENABLED",
  "PDD_UNION_ENABLED",
  "PDD_UNION_CLIENT_ID",
  "PDD_UNION_CLIENT_SECRET",
  "PDD_UNION_PID",
  "PDD_UNION_QPS",
];
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  setAutolinkEnvOn();
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  store = await import("../src/lib/affiliate-store.ts");
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
});

after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const mod = await import("../src/lib/cache.ts");
  mod.invalidateReadCache();
  seq = 0;
}

async function seedPost(title: string): Promise<number> {
  seq += 1;
  return db.insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', '', 'published', 0, 0, 0, 0, '2026-01-01 00:00:00', ?, '2026-01-01 00:00:00')`,
    [channelId, title, "超值好物分享，没有任何链接", `autolink-${seq}`]
  );
}

async function linkRows(
  postId: number
): Promise<{ raw_url: string; target_url: string; label: string; provider: string }[]> {
  const rows = await db.all<{
    raw_url: string;
    target_url: string;
    label: string;
    provider: string;
  }>(
    `SELECT raw_url, target_url, label, provider FROM post_links WHERE post_id = ? ORDER BY id ASC`,
    [postId]
  );
  return rows;
}

test("写库：唯一候选挂链成功，monetizable 触发器生效；重跑幂等不再插", async () => {
  await freshDb();
  const postId = await seedPost("小米蓝牙耳机 19.9元 限时特惠");
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 无线运动 限时特惠 双耳",
        priceYuan: 19,
        goodsSign: "WRITESIGN",
        goodsId: "909",
      }),
    ],
    promotionUrl: PROMO_URL.replace("SIGNTEST", "WRITESIGN"),
  });
  const written = await store.convertAndStoreAffiliateLinks({
    postId,
    content: "超值好物分享，没有任何链接",
    title: "小米蓝牙耳机 19.9元 限时特惠",
    pdd: { transport: gw.transport, cached: noCache },
  });
  assert.equal(written, 1);
  const rows = await linkRows(postId);
  assert.equal(rows.length, 1, "每帖最多插 1 条 pdd 行");
  assert.equal(rows[0]?.provider, "pdd");
  assert.equal(
    rows[0]?.raw_url,
    "https://mobile.yangkeduo.com/goods.html?goods_id=909&goods_sign=WRITESIGN"
  );
  assert.equal(rows[0]?.target_url, PROMO_URL.replace("SIGNTEST", "WRITESIGN"));
  assert.equal(rows[0]?.label, "去拼多多购买");
  const post = await db.one<{ monetizable: number }>("SELECT monetizable FROM posts WHERE id = ?", [
    postId,
  ]);
  assert.equal(Number(post?.monetizable ?? 0), 1, "AFTER INSERT 触发器应当置 monetizable=1");

  // 幂等：重跑时触发条件已不满足（有 pdd 行），零请求零写库
  const gw2 = pddGateway();
  const written2 = await store.convertAndStoreAffiliateLinks({
    postId,
    content: "超值好物分享，没有任何链接",
    title: "小米蓝牙耳机 19.9元 限时特惠",
    pdd: { transport: gw2.transport },
  });
  assert.equal(written2, 0);
  assert.equal(gw2.calls.length, 0, "已有 pdd 行的重跑不得发任何请求");
  assert.equal((await linkRows(postId)).length, 1);
});

test("写库：已有商品域 raw 链接（jd）→ 不触发", async () => {
  await freshDb();
  const postId = await seedPost("京东自营水杯 29元 促销");
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
     VALUES (?, ?, ?, '查看原文详情', 0, '')`,
    [postId, "https://item.jd.com/100012043978.html", "https://item.jd.com/100012043978.html"]
  );
  const gw = pddGateway();
  await store.convertAndStoreAffiliateLinks({
    postId,
    content: "超值好物分享",
    title: "京东自营水杯 29元 促销",
    pdd: { transport: gw.transport, cached: noCache },
  });
  assert.equal(gw.calls.length, 0, "已有商品域 raw 链接不得发搜索请求");
  assert.equal((await linkRows(postId)).length, 1);
});

test("写库：多候选 skip 不写库；黑名单标题不触发", async () => {
  await freshDb();
  const postId = await seedPost("小米蓝牙耳机 19.9元 限时特惠");
  const gw = pddGateway({
    goods: [
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 双耳",
        priceYuan: 19.5,
        goodsSign: "E50000",
        goodsId: "5",
      }),
      goods({
        goodsName: "小米蓝牙耳机 限时特惠 运动版",
        priceYuan: 19.9,
        goodsSign: "F60000",
        goodsId: "6",
      }),
    ],
  });
  const written = await store.convertAndStoreAffiliateLinks({
    postId,
    content: "超值好物分享",
    title: "小米蓝牙耳机 19.9元 限时特惠",
    pdd: { transport: gw.transport, cached: noCache },
  });
  assert.equal(written, 0);
  assert.ok(
    gw.calls.some((c) => c.type === "pdd.ddk.goods.search"),
    "多候选时搜索已发出"
  );
  assert.equal(gw.calls.filter((c) => c.type === "pdd.ddk.goods.promotion.url.generate").length, 0);
  assert.equal((await linkRows(postId)).length, 0, "多候选 skip 必须不写库");

  // 黑名单标题：连搜索都不发
  const gw2 = pddGateway({
    goods: [goods({ goodsName: "签到奖品", priceYuan: 5, goodsSign: "G70000", goodsId: "7" })],
  });
  await store.convertAndStoreAffiliateLinks({
    postId,
    content: "超值好物分享",
    title: "签到抽奖 5元 好礼",
    pdd: { transport: gw2.transport },
  });
  assert.equal(gw2.calls.length, 0);
  assert.equal((await linkRows(postId)).length, 0);
});

test("写库：总开关关闭 → 零请求零写库", async () => {
  await freshDb();
  const postId = await seedPost("小夜灯 5元 补光");
  const previous = process.env.AUTOLINK_ENABLED;
  delete process.env.AUTOLINK_ENABLED;
  try {
    const gw = pddGateway();
    const written = await store.convertAndStoreAffiliateLinks({
      postId,
      content: "超值好物分享",
      title: "小夜灯 5元 补光",
      pdd: { transport: gw.transport, cached: noCache },
    });
    assert.equal(written, 0);
    assert.equal(gw.calls.length, 0, "开关关闭不得发任何网关请求");
    assert.equal((await linkRows(postId)).length, 0);
  } finally {
    if (previous === undefined) delete process.env.AUTOLINK_ENABLED;
    else process.env.AUTOLINK_ENABLED = previous;
  }
});

test("候选 token 匹配（中文 bigram 修正）：容忍促销尾词与括号断词，拒绝错品牌/缺规格套装", () => {
  // 生产实测反例：帖「玛丽黛佳自然生动眉笔送替换装」应匹配带替换装商品，而非被整串逐字卡死
  const browTokens = extractTitleTokens("玛丽黛佳自然生动眉笔送替换装 19元");
  assert.equal(
    candidateMatchesTokens(
      browTokens,
      "【玛丽黛佳】自然生动眉笔(自然款)带替换芯不脱色持久防水防汗"
    ),
    true
  );
  // 促销尾词本身未出现在商品名时仍可过（覆盖率 ≥0.75），但完全不同的品牌/主体不能过
  assert.equal(
    candidateMatchesTokens(extractTitleTokens("恭王府文创国风香膏 23元"), "故宫文创珍宝小羊香膏"),
    false
  );

  // 规格锚点硬约束：3瓶 套装绝不能匹配不含 3瓶 的单瓶 60ml 商品（即便整体 bigram 覆盖率 >0.75）
  const sprayTokens = extractTitleTokens("诺斯清生理性海盐水鼻腔喷雾器任选3瓶 86元");
  assert.equal(
    candidateMatchesTokens(sprayTokens, "【诺斯清】生理性海盐水鼻腔喷雾器60ml清洁护理液正品包邮"),
    false
  );
  assert.equal(
    candidateMatchesTokens(sprayTokens, "【诺斯清】生理性海盐水鼻腔喷雾器60ml*3瓶任选组合装"),
    true
  );

  // 纯拉丁/短规格 token 仍精确包含
  assert.equal(candidateMatchesTokens(["340g"], "中粮梅林午餐肉罐头340g*3罐"), true);
  assert.equal(candidateMatchesTokens(["340g"], "中粮梅林午餐肉罐头200g"), false);
});
