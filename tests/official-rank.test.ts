import test from "node:test";
import assert from "node:assert/strict";

import {
  buildJdJingfenParams,
  buildOfficialRankContent,
  buildOfficialRankFingerprint,
  buildOfficialRankTitle,
  buildPddRecommendParams,
  buildTbOfficialParams,
  collectJdOfficialRank,
  collectOfficialRank,
  collectPddOfficialRank,
  collectTbOfficialRank,
  JD_OFFICIAL_SUB_UNION_ID,
  OFFICIAL_RANK_SOURCE_NAME,
  OFFICIAL_RANK_TITLE_MAX,
  officialRankDateKey,
  officialRankStableKey,
  parseJdOfficialRank,
  parseJdPromotionClickUrl,
  parsePddOfficialRank,
  parsePddPromotionUrl,
  parseTbOfficialRank,
  readOfficialRankConfigs,
  selectOfficialRank,
  type OfficialRankItem,
} from "../src/lib/official-rank.ts";
import type { JdUnionConfig } from "../src/lib/jd-union.ts";
import type { PddUnionConfig } from "../src/lib/pdd-union.ts";
import type { TbUnionConfig } from "../src/lib/tb-union.ts";

const jdConfig: JdUnionConfig = {
  appKey: "test-jd-key",
  appSecret: "test-jd-secret",
  pid: "site-1",
  siteId: "1001",
  positionId: "2002",
  apiUrl: "https://api.jd.test/router",
  sceneId: "1",
  timeoutMs: 3_000,
  maxRetries: 0,
  qps: 10,
  cacheTtlMs: 600_000,
};

const tbConfig: TbUnionConfig = {
  appKey: "test-tb-key",
  appSecret: "test-tb-secret",
  adzoneId: "99887766",
  session: "",
  apiUrl: "https://tb.test/router",
  method: "",
  itemParam: "item_url",
  itemValue: "url",
  timeoutMs: 3_000,
  qps: 2,
  cacheTtlMs: 600_000,
};

const pddConfig: PddUnionConfig = {
  clientId: "test-pdd-client",
  clientSecret: "test-pdd-secret",
  pid: "44250702_320001377",
  apiUrl: "https://pdd.test/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  timeoutMs: 3_000,
  qps: 10,
  cacheTtlMs: 600_000,
};

const jdItem = (over: Record<string, unknown> = {}) => ({
  skuId: "100012043978",
  itemId: "ENC_ITEM_001",
  skuName: "测试商品A",
  priceInfo: { lowestPrice: 19.9, lowestCouponPrice: 15.9, price: 19.9 },
  commissionInfo: { commission: 2.4, commissionShare: 12.5 },
  materialUrl: "jingfen.jd.com/detail/AbCdEf0123456789_xyz9876543210.html",
  imageInfo: { imageList: [{ url: "https://img14.360buyimg.com/pop/a.jpg" }] },
  shopInfo: { shopName: "测试旗舰店" },
  ...over,
});

test("京东榜单解析：wrapper/queryResult 字符串、协议相对 materialUrl 补 https、字段映射", () => {
  const payload = {
    jd_union_open_goods_jingfen_query_responce: {
      code: "0",
      queryResult: JSON.stringify({
        code: 200,
        message: "success",
        data: [
          jdItem(),
          jdItem({
            itemId: "ENC_ITEM_002",
            skuName: "测试商品B",
            priceInfo: { lowestPrice: 30, price: 30 },
          }),
        ],
      }),
    },
  };
  const parsed = parseJdOfficialRank(payload);
  assert.equal(parsed.code, 200);
  assert.equal(parsed.items.length, 2);
  const [first] = parsed.items;
  assert.equal(first.title, "测试商品A");
  assert.equal(first.materialUrl.startsWith("https://jingfen.jd.com/detail/"), true);
  assert.equal(first.productUrl, "https://item.jd.com/100012043978.html");
  assert.equal(first.price, 19.9);
  assert.equal(first.couponPrice, 15.9);
  assert.equal(first.commissionRate, 12.5);
  assert.equal(first.commissionAmount, 2.4);
  assert.equal(first.image, "https://img14.360buyimg.com/pop/a.jpg");
  assert.equal(first.shopName, "测试旗舰店");
});

test("京东榜单解析：业务错误码与坏数据不崩、缺 materialUrl/标题的条目被丢弃", () => {
  const err = parseJdOfficialRank({
    jd_union_open_goods_jingfen_query_responce: {
      queryResult: JSON.stringify({ code: 401, message: "资源位未生效或已失效" }),
    },
  });
  assert.equal(err.code, 401);
  assert.equal(err.items.length, 0);
  assert.deepEqual(parseJdOfficialRank(null).items, []);
  const mixed = parseJdOfficialRank({
    jd_union_open_goods_jingfen_query_responce: {
      queryResult: JSON.stringify({
        code: 200,
        data: [jdItem({ materialUrl: "" }), jdItem({ skuName: "" }), jdItem({ itemId: "OK" })],
      }),
    },
  });
  assert.equal(mixed.items.length, 1);
  assert.equal(mixed.items[0].key, "OK");
});

test("京东榜单选取：按佣金比例降序，同比例按佣金金额，取 TOP3", () => {
  const parsed = parseJdOfficialRank({
    jd_union_open_goods_jingfen_query_responce: {
      queryResult: JSON.stringify({
        code: 200,
        data: [
          jdItem({ itemId: "A", commissionInfo: { commission: 1, commissionShare: 5 } }),
          jdItem({ itemId: "B", commissionInfo: { commission: 3, commissionShare: 20 } }),
          jdItem({ itemId: "C", commissionInfo: { commission: 9, commissionShare: 20 } }),
          jdItem({ itemId: "D", commissionInfo: { commission: 10, commissionShare: 30 } }),
          jdItem({ itemId: "E", commissionInfo: { commission: 0.1, commissionShare: 1 } }),
        ],
      }),
    },
  });
  const top = selectOfficialRank(parsed.items, 3);
  assert.deepEqual(
    top.map((i) => i.key),
    ["D", "C", "B"]
  );
  assert.deepEqual(selectOfficialRank(parsed.items, 0), []);
  assert.equal(
    selectOfficialRank(
      [
        { commissionRate: -1, commissionAmount: 1, price: 1 },
        { commissionRate: null, commissionAmount: null, price: null },
      ],
      5
    ).length,
    1
  );
});

test("京东推广链解析：只认 https + jd.com 域名，拒绝明文/外域/空", () => {
  const ok = parseJdPromotionClickUrl({
    jd_union_open_promotion_common_get_responce: {
      code: "0",
      getResult: JSON.stringify({
        code: 200,
        data: { clickURL: "https://union-click.jd.com/jdc?e=abc" },
      }),
    },
  });
  assert.equal(ok, "https://union-click.jd.com/jdc?e=abc");
  assert.equal(parseJdPromotionClickUrl({ clickURL: "http://union-click.jd.com/jdc?e=abc" }), null);
  assert.equal(parseJdPromotionClickUrl({ clickURL: "https://evil.example.com/x" }), null);
  // 全局白名单内但非京东推广域（淘宝短链）也必须被京东专属主机校验拒掉
  assert.equal(parseJdPromotionClickUrl({ clickURL: "https://s.click.taobao.com/x" }), null);
  assert.equal(parseJdPromotionClickUrl({}), null);
});

test("京东请求参数：jingfen 方法必填字段与签名稳定", () => {
  const params = buildJdJingfenParams(jdConfig, { timestamp: "2026-12-31 00:00:00" });
  assert.equal(params.method, "jd.union.open.goods.jingfen.query");
  assert.equal(params.v, "1.0");
  assert.equal(params.app_key, "test-jd-key");
  assert.equal(params.timestamp, "2026-12-31 00:00:00");
  assert.match(params.sign, /^[0-9A-F]{32}$/);
  const req = JSON.parse(params["360buy_param_json"]) as {
    goodsReq: { eliteId: number; sortName: string; sort: string };
  };
  assert.equal(req.goodsReq.eliteId, 129);
  assert.equal(req.goodsReq.sortName, "commissionShare");
  assert.equal(req.goodsReq.sort, "desc");
  assert.deepEqual(buildJdJingfenParams(jdConfig, { timestamp: "2026-12-31 00:00:00" }), params);
});

function fakeJdFetch() {
  const calls: string[] = [];
  const promoReqs: Array<{ materialId?: string; subUnionId?: string; pid?: string }> = [];
  const grant = new Map<string, boolean>([
    ["https://jingfen.jd.com/detail/AbCdEf0123456789_xyz9876543210.html", true],
  ]);
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push(String(body.get("method") ?? ""));
    if (body.get("method") === "jd.union.open.goods.jingfen.query") {
      return new Response(
        JSON.stringify({
          jd_union_open_goods_jingfen_query_responce: {
            queryResult: JSON.stringify({
              code: 200,
              data: [
                jdItem({
                  itemId: "LOWEST",
                  commissionInfo: { commission: 0.1, commissionShare: 1 },
                }),
                jdItem({
                  itemId: "TOP",
                  materialUrl: "jingfen.jd.com/detail/AbCdEf0123456789_xyz9876543210.html",
                  commissionInfo: { commission: 9, commissionShare: 40 },
                }),
                jdItem({
                  itemId: "FAIL_LINK",
                  materialUrl: "jingfen.jd.com/detail/ZZZZZZZZZZZZZZZZ_yyyyyyyyyyyyyyyy.html",
                  commissionInfo: { commission: 8, commissionShare: 30 },
                }),
              ],
            }),
          },
        }),
        { status: 200 }
      );
    }
    const req = JSON.parse(String(body.get("360buy_param_json") ?? "{}")) as {
      promotionCodeReq?: { materialId?: string; subUnionId?: string; pid?: string };
    };
    if (req.promotionCodeReq) promoReqs.push(req.promotionCodeReq);
    const mid = req.promotionCodeReq?.materialId ?? "";
    const click = grant.get(mid) ? "https://union-click.jd.com/jdc?e=ok" : "";
    return new Response(
      JSON.stringify({
        jd_union_open_promotion_common_get_responce: {
          getResult: JSON.stringify({
            code: click ? 200 : 2001104,
            message: click ? "" : "商品不在推广中",
            data: click ? { clickURL: click } : {},
          }),
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  return { fetchImpl, calls, grant, promoReqs };
}

test("京东采集端到端：转链失败自动顺延候选，rank 连续且推广链为我方 union-click", async () => {
  const { fetchImpl, calls, promoReqs } = fakeJdFetch();
  const items = await collectJdOfficialRank(jdConfig, {
    fetchImpl,
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
  });
  assert.equal(calls[0], "jd.union.open.goods.jingfen.query");
  // 生产实测：只传 pid 会被京东拒（2001215），必须走固定归因位 subUnionId
  assert.equal(promoReqs.length >= 1, true);
  assert.equal(
    promoReqs.every((r) => r.subUnionId === JD_OFFICIAL_SUB_UNION_ID),
    true
  );
  assert.equal(
    promoReqs.every((r) => !("pid" in r)),
    true
  );
  assert.equal(items.length, 2, "高佣 30% 转链失败，只剩 40% 与 1% 两条能出链");
  assert.deepEqual(
    items.map((i) => i.rank),
    [1, 2]
  );
  assert.equal(items[0].platform, "jd");
  assert.equal(items[0].provider, "jd");
  assert.equal(items[0].promoUrl, "https://union-click.jd.com/jdc?e=ok");
  assert.equal(
    items.every((i) => i.promoUrl.startsWith("https://")),
    true
  );
});

test("淘宝榜单解析：income_rate 字符串、优先 coupon_share_url、非白名单链接丢弃", () => {
  const payload = {
    tbk_dg_material_optional_upgrade_response: {
      result_list: {
        map_data: [
          {
            item_basic_info: {
              title: "淘宝商品A",
              pict_url: "//img.alicdn.com/a.jpg",
              num_iid: 123456789,
              shop_title: "淘宝店",
              tk_total_sales: "2万",
            },
            price_promotion_info: { final_promotion_price: "19.90", zk_final_price: "29.90" },
            publish_info: {
              income_rate: "3.5",
              income_info: { commission_amount: "0.70" },
              coupon_share_url: "https://s.click.taobao.com/abcdef?coupon=1",
              click_url: "https://s.click.taobao.com/fallback",
            },
          },
          {
            item_basic_info: { title: "淘宝商品B" },
            price_promotion_info: { zk_final_price: "9.9" },
            publish_info: {
              income_rate: "8",
              income_info: { commission_amount: "0.79" },
              click_url: "https://uland.taobao.com/x",
            },
          },
          {
            item_basic_info: { title: "外域商品" },
            publish_info: { income_rate: "99", click_url: "https://evil.example.com/p" },
          },
        ],
      },
    },
  };
  const parsed = parseTbOfficialRank(payload);
  assert.equal(parsed.code, 200);
  assert.equal(parsed.items.length, 2);
  const top = selectOfficialRank(parsed.items, 3);
  assert.deepEqual(
    top.map((i) => i.title),
    ["淘宝商品B", "淘宝商品A"]
  );
  const a = parsed.items.find((i) => i.title === "淘宝商品A");
  assert.ok(a);
  assert.equal(a.promoUrl, "https://s.click.taobao.com/abcdef?coupon=1");
  assert.equal(a.commissionRate, 3.5);
  assert.equal(a.commissionAmount, 0.7);
  assert.equal(a.price, 19.9);
  assert.equal(a.productUrl, "https://item.taobao.com/item.htm?id=123456789");
  assert.equal(a.image, "https://img.alicdn.com/a.jpg");
});

test("淘宝榜单解析：error_response 判错误而非空成功", () => {
  const parsed = parseTbOfficialRank({
    error_response: { code: 11, sub_code: "isv.permission", sub_msg: "权限不足" },
  });
  assert.equal(parsed.code, 11);
  assert.equal(parsed.items.length, 0);
  assert.match(parsed.message, /权限不足/);
  const nonNumeric = parseTbOfficialRank({
    error_response: { code: "isv.invalid", sub_msg: "bad code" },
  });
  assert.equal(nonNumeric.code, null);
  assert.equal(nonNumeric.items.length, 0);
});

test("淘宝榜单解析：全局白名单内但非淘宝域名（item.jd.com）的链接被丢弃", () => {
  const parsed = parseTbOfficialRank({
    tbk_dg_material_optional_upgrade_response: {
      result_list: {
        map_data: [
          {
            item_basic_info: { title: "跨平台链接商品", item_id: "X1" },
            publish_info: { income_rate: "50", click_url: "https://item.jd.com/x" },
          },
        ],
      },
    },
  });
  assert.equal(parsed.items.length, 0);
});

test("淘宝请求参数与多关键词采集：合并去重后按佣金比例取 TOP3", async () => {
  const params = buildTbOfficialParams(tbConfig, "纸巾", { timestamp: "2026-12-31 00:00:00" });
  assert.equal(params.method, "taobao.tbk.dg.material.optional.upgrade");
  assert.equal(params.adzone_id, "99887766");
  assert.equal(params.q, "纸巾");
  assert.equal(params.v, "2.0");
  assert.match(params.sign, /^[0-9A-F]{32}$/);

  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const q = new URLSearchParams(String(init?.body ?? "")).get("q") ?? "";
    const rate = q === "纸巾" ? "5" : "12";
    const url =
      q === "纸巾" ? "https://s.click.taobao.com/paper" : "https://s.click.taobao.com/snack";
    return new Response(
      JSON.stringify({
        tbk_dg_material_optional_upgrade_response: {
          result_list: {
            map_data: [
              {
                item_basic_info: { title: `商品-${q}`, item_id: `T_${q}` },
                price_promotion_info: { final_promotion_price: "10" },
                publish_info: {
                  income_rate: rate,
                  income_info: { commission_amount: "0.5" },
                  click_url: url,
                },
              },
            ],
          },
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  const items = await collectTbOfficialRank(tbConfig, {
    fetchImpl,
    keywords: ["纸巾", "零食"],
    delayMs: 0,
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].platform, "tb");
  assert.equal(items[0].title, "商品-零食");
  assert.equal(items[0].rank, 1);
  assert.equal(items[1].title, "商品-纸巾");
  assert.equal(items[0].promoUrl, "https://s.click.taobao.com/snack");
});

test("淘宝多关键词按商品键去重：同一商品不同推广链只保留一条，不占两个名额", async () => {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const q = new URLSearchParams(String(init?.body ?? "")).get("q") ?? "";
    return new Response(
      JSON.stringify({
        tbk_dg_material_optional_upgrade_response: {
          result_list: {
            map_data: [
              {
                item_basic_info: { title: `同一商品-${q}`, item_id: "SAME_ITEM" },
                price_promotion_info: { final_promotion_price: "10" },
                publish_info: {
                  income_rate: "8",
                  income_info: { commission_amount: "0.8" },
                  click_url: `https://s.click.taobao.com/${q}`,
                },
              },
              ...(q === "零食"
                ? [
                    {
                      item_basic_info: { title: "另一商品", item_id: "OTHER_ITEM" },
                      price_promotion_info: { final_promotion_price: "20" },
                      publish_info: {
                        income_rate: "3",
                        income_info: { commission_amount: "0.6" },
                        click_url: "https://s.click.taobao.com/other",
                      },
                    },
                  ]
                : []),
            ],
          },
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  const items = await collectTbOfficialRank(tbConfig, {
    fetchImpl,
    keywords: ["纸巾", "零食"],
    delayMs: 0,
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
  });
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((i) => i.key),
    ["SAME_ITEM", "OTHER_ITEM"]
  );
});

test("拼多多榜单解析：分转元、promotion_rate 千分比转百分比、券后价与佣金估算", () => {
  const payload = {
    goods_basic_detail_response: {
      list: [
        {
          goods_id: 967724577930,
          goods_sign: "E9f2Qzqvyh5tvwoBwfDBHbRi65Zc5yfYEg_J4mDoaLHB",
          goods_name: "悬挂式抽纸",
          min_group_price: 690,
          price: 690,
          coupon_discount: 100,
          promotion_rate: 96,
          goods_thumbnail_url: "https://img.pddpic.com/a.jpg",
          mall_name: "某某旗舰店",
          realtime_sales_tip: "563",
        },
        {
          goods_id: 2,
          goods_sign: "SIGN2",
          goods_name: "无佣金商品",
          min_group_price: 500,
          promotion_rate: 0,
        },
      ],
    },
  };
  const parsed = parsePddOfficialRank(payload);
  assert.equal(parsed.code, 0);
  assert.equal(parsed.items.length, 2);
  const [first] = parsed.items;
  assert.equal(first.price, 6.9);
  assert.equal(first.couponPrice, 5.9);
  assert.equal(first.commissionRate, 9.6);
  assert.equal(first.commissionAmount, 0.66);
  assert.equal(first.productUrl, "https://mobile.yangkeduo.com/goods.html?goods_id=967724577930");
  assert.equal(first.salesTip, "563");
  assert.equal(selectOfficialRank(parsed.items, 3)[0].goodsId, "967724577930");
});

test("拼多多推广链解析：只接受 https + yangkeduo/pinduoduo 域名", () => {
  assert.equal(
    parsePddPromotionUrl({
      goods_promotion_url_generate_response: {
        goods_promotion_url_list: [
          { mobile_url: "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=1" },
        ],
      },
    }),
    "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=1"
  );
  assert.equal(
    parsePddPromotionUrl({
      goods_promotion_url_generate_response: {
        goods_promotion_url_list: [{ mobile_url: "https://evil.example.com/x" }],
      },
    }),
    null
  );
  // 全局白名单内但非拼多多域名（淘宝联盟链）同样必须返回 null
  assert.equal(
    parsePddPromotionUrl({
      goods_promotion_url_generate_response: {
        goods_promotion_url_list: [{ mobile_url: "https://uland.taobao.com/x" }],
      },
    }),
    null
  );
  assert.equal(
    parsePddPromotionUrl({ error_response: { error_code: 50001, sub_msg: "参数错误" } }),
    null
  );
});

test("拼多多请求参数与采集端到端：自动跳过无 goods_sign，生成链失败顺延", async () => {
  const params = buildPddRecommendParams(pddConfig, { timestamp: "1798596000" });
  assert.equal(params.type, "pdd.ddk.goods.recommend.get");
  assert.equal(params.channel_type, "2");
  assert.equal(params.pid, "44250702_320001377");
  assert.equal(params.custom_parameters, JSON.stringify({ uid: "xianbaoju" }));
  assert.match(params.sign, /^[0-9A-F]{32}$/);
  assert.equal(OFFICIAL_RANK_SOURCE_NAME.length > 0, true);

  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (body.get("type") === "pdd.ddk.goods.recommend.get") {
      return new Response(
        JSON.stringify({
          goods_basic_detail_response: {
            list: [
              {
                goods_id: 1,
                goods_sign: "S1",
                goods_name: "低佣",
                price: 1000,
                promotion_rate: 10,
              },
              {
                goods_id: 2,
                goods_sign: "S2",
                goods_name: "高佣失败",
                price: 2000,
                promotion_rate: 90,
              },
              {
                goods_id: 3,
                goods_sign: "S3",
                goods_name: "次高佣",
                price: 3000,
                promotion_rate: 60,
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    const signs = JSON.parse(body.get("goods_sign_list") ?? "[]") as string[];
    const sign = signs[0] ?? "";
    if (sign === "S2") {
      return new Response(
        JSON.stringify({ error_response: { error_code: 50001, sub_msg: "商品已失效" } }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        goods_promotion_url_generate_response: {
          goods_promotion_url_list: [
            {
              mobile_url: `https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_sign=${sign}`,
            },
          ],
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  const items = await collectPddOfficialRank(pddConfig, {
    fetchImpl,
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
  });
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((i) => i.key),
    ["3", "1"]
  );
  assert.equal(items[0].promoUrl.includes("goods_sign=S3"), true);
  assert.equal(items[1].rank, 2);
});

const sampleItem: OfficialRankItem = {
  platform: "jd",
  provider: "jd",
  rank: 1,
  listName: "京东热销榜",
  key: "ENC_KEY_123",
  title: "超长标题".repeat(40),
  price: 19.9,
  couponPrice: 15.9,
  commissionRate: 12.5,
  commissionAmount: 2.4,
  image: "https://img14.360buyimg.com/pop/a.jpg",
  productUrl: "https://item.jd.com/100.html",
  promoUrl: "https://union-click.jd.com/jdc?e=secret",
  shopName: "测试旗舰店",
  salesTip: "",
};

test("标题与正文：前缀保留、≤120 码点截断、正文不带佣金与推广声明且含直达链接行", () => {
  const title = buildOfficialRankTitle(sampleItem);
  assert.equal(Array.from(title).length <= OFFICIAL_RANK_TITLE_MAX, true);
  assert.equal(title.startsWith("京东热销榜TOP1｜"), true);
  assert.equal(title.endsWith("…"), true);
  const short = buildOfficialRankTitle({ ...sampleItem, title: "短标题\u0007\n" });
  assert.equal(short, "京东热销榜TOP1｜短标题");
  const content = buildOfficialRankContent(sampleItem, { nowMs: Date.UTC(2026, 11, 31, 2, 0, 0) });
  // 2026-12-31 用户指令：正文不再展示佣金信息
  assert.equal(content.includes("佣金比例"), false);
  assert.equal(content.includes("预计佣金"), false);
  assert.match(content, /价格 ¥19\.90/);
  assert.match(content, /券后价 ¥15\.90/);
  assert.equal(content.includes("含推广链接"), false);
  // 2026-12-31 用户指令把推广链从 CTA-only 改为正文可见：正文必须包含 fixture 的 promoUrl
  assert.equal(content.includes("直达链接：https://union-click.jd.com/jdc?e=secret"), true);
});

test("指纹：平台+东八区日期+商品键稳定，跨日/跨商品不同", () => {
  const ms = Date.UTC(2026, 11, 31, 15, 59, 0); // 东八区 2026-12-31 23:59
  assert.equal(officialRankDateKey(ms), "20261231");
  assert.equal(officialRankDateKey(ms + 60_000), "20270101");
  const a = buildOfficialRankFingerprint("jd", "SKU1", ms);
  assert.equal(a, buildOfficialRankFingerprint("jd", "SKU1", ms));
  assert.notEqual(a, buildOfficialRankFingerprint("tb", "SKU1", ms));
  assert.notEqual(a, buildOfficialRankFingerprint("jd", "SKU2", ms));
  assert.notEqual(a, buildOfficialRankFingerprint("jd", "SKU1", ms + 60_000));
});

test("缺 code 的畸形响应不当作成功：京东/淘宝/拼多多均判错", async () => {
  assert.equal(parseJdOfficialRank({ jd_union_open_goods_jingfen_query_responce: {} }).code, null);
  assert.equal(
    parsePddOfficialRank({ error_response: { error_code: "bad", sub_msg: "x" } }).code,
    null
  );
  const emptyFetch = (async () =>
    new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
  const tbBadFetch = (async () =>
    new Response(JSON.stringify({ error_response: { code: "isv.invalid", sub_msg: "bad" } }), {
      status: 200,
    })) as typeof fetch;
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  await assert.rejects(
    () => collectJdOfficialRank(jdConfig, { fetchImpl: emptyFetch, nowMs }),
    /code=null/
  );
  await assert.rejects(
    () => collectTbOfficialRank(tbConfig, { fetchImpl: tbBadFetch, keywords: ["纸巾"], nowMs }),
    /code=null/
  );
  await assert.rejects(
    () => collectPddOfficialRank(pddConfig, { fetchImpl: emptyFetch, nowMs }),
    /code=null/
  );
});

test("入口：未配置平台返回 disabled 且零请求；请求异常收敛为脱敏 error", async () => {
  const disabled = await collectOfficialRank("jd", { jd: null, tb: null, pdd: null });
  assert.equal(disabled.status, "disabled");
  assert.deepEqual(disabled.items, []);

  const failingFetch = (async () => {
    throw new Error("connect ECONNREFUSED app_secret=leak-me");
  }) as typeof fetch;
  const failed = await collectOfficialRank(
    "jd",
    { jd: jdConfig, tb: null, pdd: null },
    { fetchImpl: failingFetch }
  );
  assert.equal(failed.status, "error");
  assert.match(failed.error ?? "", /ECONNREFUSED/);
  assert.equal((failed.error ?? "").includes("leak-me"), false);
});

test("配置入口：三平台配置读取在未启用环境返回全 null 不抛错", () => {
  const saved = {
    jd: process.env.JD_UNION_ENABLED,
    tb: process.env.TB_UNION_ENABLED,
    pdd: process.env.PDD_UNION_ENABLED,
  };
  process.env.JD_UNION_ENABLED = "0";
  process.env.TB_UNION_ENABLED = "0";
  process.env.PDD_UNION_ENABLED = "0";
  try {
    const configs = readOfficialRankConfigs();
    assert.deepEqual(configs, { jd: null, tb: null, pdd: null });
  } finally {
    if (saved.jd === undefined) delete process.env.JD_UNION_ENABLED;
    else process.env.JD_UNION_ENABLED = saved.jd;
    if (saved.tb === undefined) delete process.env.TB_UNION_ENABLED;
    else process.env.TB_UNION_ENABLED = saved.tb;
    if (saved.pdd === undefined) delete process.env.PDD_UNION_ENABLED;
    else process.env.PDD_UNION_ENABLED = saved.pdd;
  }
});

// ---------------- 2026-12-31 用户指令：官方热榜自动内容去重（纯追加用例） ----------------

test("officialRankStableKey：pdd 用 goodsId 稳定键；jd/tb 用归一化标题+价格且价格参与键", () => {
  // pdd goodsId 联盟返回稳定：key 直接用 goodsId，标题/价格变化不影响键
  const pdd = officialRankStableKey({
    platform: "pdd",
    key: "967724577930",
    title: "悬挂式抽纸",
    price: 6.9,
  });
  assert.equal(pdd, "pdd:967724577930");
  assert.equal(
    pdd,
    officialRankStableKey({ platform: "pdd", key: "967724577930", title: "标题换了", price: 99 })
  );
  // jd/tb：itemId 与 materialUrl 每批漂移，改用归一化标题（空白/标点归一、小写）+ 价格
  const jdA = officialRankStableKey({
    platform: "jd",
    key: "ENC_ITEM_001",
    title: "测试 商品A",
    price: 19.9,
  });
  assert.equal(
    jdA,
    officialRankStableKey({
      platform: "jd",
      key: "ENC_ITEM_999",
      title: "测试商品A！",
      price: 19.9,
    })
  );
  assert.equal(
    jdA,
    officialRankStableKey({ platform: "jd", key: "ENC_ITEM_001", title: "测试商品A", price: 19.9 })
  );
  // 价格不同 → 键不同（同款不同价允许再发）
  assert.notEqual(
    jdA,
    officialRankStableKey({ platform: "jd", key: "ENC_ITEM_001", title: "测试商品A", price: 29.9 })
  );
  assert.equal(
    officialRankStableKey({ platform: "jd", key: "ENC_ITEM_001", title: "测试商品A", price: null }),
    "jd:title:测试商品a|price="
  );
});

test("指纹漂移场景：同标题同价格不同 item.key 两次构建指纹相同（buildPublishPlan 同口径）", () => {
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  // buildPublishPlan 内部即 buildOfficialRankFingerprint(platform, officialRankStableKey(item), nowMs)
  const fingerprintOf = (key: string, ms: number) =>
    buildOfficialRankFingerprint(
      "jd",
      officialRankStableKey({ platform: "jd", key, title: "高佣纸巾 24包", price: 19.9 }),
      ms
    );
  // 联盟每批返回不同 itemId / 不同 jingfen token：旧口径指纹漂移，新口径必须稳定
  assert.equal(
    fingerprintOf("ITEM_R1", nowMs),
    fingerprintOf("jingfen.jd.com/detail/tokenB.html", nowMs)
  );
  // 跨日（东八区）日期进指纹，跨日仍可重新发布
  assert.notEqual(
    fingerprintOf("ITEM_R1", nowMs),
    fingerprintOf("ITEM_R1", nowMs + 24 * 3_600_000)
  );
});
