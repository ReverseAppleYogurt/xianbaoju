import test, { mock } from "node:test";
import assert from "node:assert/strict";

import type { Transport, TransportRequest } from "../src/lib/jd-union.ts";
import { normalizeCategory } from "../src/lib/post-categories.ts";
import {
  DEFAULT_MATERIAL_CATEGORY,
  defaultMaterialSlot,
  materialKeywordForCategory,
  materialSlotForCategory,
  materialSlotForChannel,
} from "../src/lib/tb-material-keyword.ts";
import {
  readTbMaterialConfig,
  rotateTbMaterialPicks,
  searchTbMaterials,
  type TbMaterialConfig,
} from "../src/lib/tb-material.ts";
import { signTopParams } from "../src/lib/tb-union.ts";

const CONFIG: TbMaterialConfig = {
  appKey: "tb-key",
  appSecret: "tb-secret-NEVER-LOG",
  adzoneId: "113700100001",
  method: "taobao.tbk.dg.material.optional.upgrade",
  apiUrl: "https://eco.taobao.com/router/rest",
  timeoutMs: 1_000,
  qps: 100,
  cacheTtlMs: 60_000,
};

const BASE_ENV: Record<string, string> = {
  TB_MATERIAL_ENABLED: "1",
  TB_MATERIAL_METHOD: CONFIG.method,
  TB_UNION_APP_KEY: CONFIG.appKey,
  TB_UNION_APP_SECRET: CONFIG.appSecret,
  TB_UNION_ADZONE_ID: CONFIG.adzoneId,
  TB_UNION_API_URL: CONFIG.apiUrl,
  TB_UNION_TIMEOUT_MS: "1000",
  TB_UNION_QPS: "100",
  TB_UNION_CACHE_TTL_MS: "60000",
};

const ENV_KEYS = Object.keys(BASE_ENV);

const noCache = <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn();
const allowAll = () => ({ ok: true, remaining: 100, retryAfter: 0 });

async function withEnv<T>(vars: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function recordingTransport(
  handler: (req: TransportRequest, attempt: number) => { status: number; text: string }
) {
  const seen: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    seen.push(req);
    return handler(req, seen.length);
  };
  return { transport, seen };
}

function payloadWith(items: unknown[]): string {
  return JSON.stringify({
    tbk_dg_material_optional_upgrade_response: {
      result_list: { map_data: items },
    },
  });
}

/* ---------------- 配置闸门：未配置 = 零请求零输出 ---------------- */

test("物料精选：未启用 / 缺 method / 非 https / 内网网关都视为未配置", async () => {
  await withEnv({ ...BASE_ENV, TB_MATERIAL_ENABLED: "" }, () => {
    assert.equal(readTbMaterialConfig(), null, "ENABLED 未置 1 必须禁用");
  });
  await withEnv({ ...BASE_ENV, TB_MATERIAL_METHOD: "  " }, () => {
    assert.equal(readTbMaterialConfig(), null, "method 缺失不得猜默认值");
  });
  await withEnv({ ...BASE_ENV, TB_UNION_API_URL: "http://eco.taobao.com/router/rest" }, () => {
    assert.equal(readTbMaterialConfig(), null, "http 网关必须拒绝");
  });
  await withEnv({ ...BASE_ENV, TB_UNION_API_URL: "https://127.0.0.1/router/rest" }, () => {
    assert.equal(readTbMaterialConfig(), null, "内网地址必须过 assertPublicUrl 被拒");
  });
  await withEnv(BASE_ENV, () => {
    const config = readTbMaterialConfig();
    assert.equal(config?.method, CONFIG.method);
    assert.equal(config?.apiUrl, CONFIG.apiUrl);
    assert.equal(config?.qps, 50, "复用 envInt 上限，100 被夹到 50");
  });
});

test("物料精选负测：未启用或显式 config=null 时 transport 调用数为 0", async () => {
  await withEnv({ ...BASE_ENV, TB_MATERIAL_ENABLED: "" }, async () => {
    const { transport, seen } = recordingTransport(() => ({ status: 200, text: payloadWith([]) }));
    assert.deepEqual(await searchTbMaterials("无线耳机", { transport }), []);
    assert.equal(seen.length, 0, "未启用时不得发出任何请求");
  });

  await withEnv({ ...BASE_ENV, TB_MATERIAL_METHOD: "" }, async () => {
    const { transport, seen } = recordingTransport(() => ({ status: 200, text: payloadWith([]) }));
    assert.deepEqual(await searchTbMaterials("无线耳机", { transport }), []);
    assert.equal(seen.length, 0, "缺 method 时不得发出任何请求");
  });

  const { transport, seen } = recordingTransport(() => ({ status: 200, text: payloadWith([]) }));
  assert.deepEqual(await searchTbMaterials("无线耳机", { config: null, transport }), []);
  assert.equal(seen.length, 0, "显式禁用时不得发出任何请求");
});

/* ---------------- 正常解析与白名单 ---------------- */

test("物料精选：解析物料、补 https、券链优先，非法域名被过滤", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: payloadWith([
      {
        item_basic_info: {
          title: "无线降噪耳机",
          pict_url: "//img.alicdn.com/bao/uploaded/i1/abc.jpg",
          zk_final_price: "129.00",
        },
        publish_info: {
          click_url: "//s.click.taobao.com/click?id=1",
          coupon_share_url: "//coupon.taobao.com/coupon?id=1",
        },
      },
      {
        item_basic_info: {
          title: "非法域商品",
          pict_url: "//img.alicdn.com/bao/uploaded/i1/bad.jpg",
          zk_final_price: "1.00",
        },
        publish_info: { click_url: "//evil.example.com/steal" },
      },
    ]),
  }));

  const picks = await searchTbMaterials("无线耳机", {
    config: CONFIG,
    transport,
    cached: noCache,
    rateLimit: allowAll,
    now: () => Date.UTC(2026, 11, 7, 0, 0, 0),
  });

  assert.equal(picks.length, 1, "非白名单 promoUrl 必须被过滤");
  assert.equal(picks[0]?.title, "无线降噪耳机");
  assert.equal(picks[0]?.pictUrl, "https://img.alicdn.com/bao/uploaded/i1/abc.jpg");
  assert.equal(picks[0]?.price, "129.00");
  assert.equal(picks[0]?.promoUrl, "https://coupon.taobao.com/coupon?id=1", "券链优先于 click_url");

  const body = new URLSearchParams(seen[0]?.body ?? "");
  assert.equal(seen[0]?.url, CONFIG.apiUrl);
  assert.equal(body.get("q"), "无线耳机");
  assert.equal(body.get("method"), CONFIG.method);
  assert.equal(body.get("adzone_id"), CONFIG.adzoneId);
  assert.equal(body.get("timestamp"), "2026-12-07 08:00:00");

  const unsigned: Record<string, string> = {};
  for (const [key, value] of body) if (key !== "sign") unsigned[key] = value;
  assert.equal(
    body.get("sign"),
    signTopParams(unsigned, CONFIG.appSecret),
    "q 必须在签名内，否则网关会判签名错误"
  );
  assert.ok(!body.toString().includes(CONFIG.appSecret), "请求体不得含明文密钥");
});

/* ---------------- 失败降级 ---------------- */

test("物料精选：code=11 / 网络异常 / 无 result_list 一律返回 [] 且不抛错", async () => {
  const code11 = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({ error_response: { code: 11, msg: "权限不足" } }),
  }));
  assert.deepEqual(
    await searchTbMaterials("code11-无线耳机", {
      config: CONFIG,
      transport: code11.transport,
      cached: noCache,
      rateLimit: allowAll,
    }),
    []
  );

  const broken = recordingTransport(() => {
    throw new Error("network down");
  });
  assert.deepEqual(
    await searchTbMaterials("网络异常-无线耳机", {
      config: CONFIG,
      transport: broken.transport,
      cached: noCache,
      rateLimit: allowAll,
    }),
    []
  );

  const noResult = recordingTransport(() => ({
    status: 200,
    text: JSON.stringify({ tbk_dg_material_optional_upgrade_response: { code: 0 } }),
  }));
  assert.deepEqual(
    await searchTbMaterials("无结果-无线耳机", {
      config: CONFIG,
      transport: noResult.transport,
      cached: noCache,
      rateLimit: allowAll,
    }),
    []
  );
});

/* ---------------- 缓存与配置指纹 ---------------- */

test("物料精选：同 keyword 命中缓存，换 keyword 或配置才重新请求", async () => {
  const { transport, seen } = recordingTransport(() => ({
    status: 200,
    text: payloadWith([
      {
        item_basic_info: { title: "缓存测试耳机", pict_url: "", zk_final_price: "9.90" },
        publish_info: { click_url: "//s.click.taobao.com/cached" },
      },
    ]),
  }));
  const keyword = `缓存命中测试-${Date.now()}`;

  const first = await searchTbMaterials(keyword, {
    config: CONFIG,
    transport,
    rateLimit: allowAll,
  });
  const second = await searchTbMaterials(keyword, {
    config: CONFIG,
    transport,
    rateLimit: allowAll,
  });
  assert.equal(first.length, 1);
  assert.deepEqual(second, first);
  assert.equal(seen.length, 1, "同 keyword 第二次必须命中 TTL 缓存");

  await searchTbMaterials(`${keyword}-2`, { config: CONFIG, transport, rateLimit: allowAll });
  assert.equal(seen.length, 2, "不同 keyword 不得复用缓存");

  await searchTbMaterials(`${keyword}-2`, {
    config: { ...CONFIG, adzoneId: "999999999999" },
    transport,
    rateLimit: allowAll,
  });
  assert.equal(seen.length, 3, "配置变更必须换缓存键（配置指纹生效）");
});

/* ---------------- 固定品类词与物料位选择 ---------------- */

test("物料品类词：保留既有白名单语义，未知/空白/非字符串返回空串", () => {
  assert.equal(materialKeywordForCategory("food"), "零食");
  assert.equal(materialKeywordForCategory("baby"), "母婴用品");
  assert.equal(materialKeywordForCategory("appliance"), "小家电");
  assert.equal(materialKeywordForCategory("digital"), "数码配件");
  assert.equal(materialKeywordForCategory("home"), "家居收纳");
  assert.equal(materialKeywordForCategory("beauty"), "美妆护肤");
  assert.equal(materialKeywordForCategory(" FOOD "), "零食", "沿用 trim + 小写语义");
  assert.equal(materialKeywordForCategory("unknown"), "");
  assert.equal(materialKeywordForCategory("__proto__"), "");
  assert.equal(materialKeywordForCategory(""), "");
  assert.equal(materialKeywordForCategory(null), "");
  assert.equal(materialKeywordForCategory(undefined), "");
});

test("物料位：materialSlotForCategory 仅接受白名单品类，category 可被 normalizeCategory 接受", () => {
  const table: Array<[string, string]> = [
    ["food", "零食"],
    ["baby", "母婴用品"],
    ["appliance", "小家电"],
    ["digital", "数码配件"],
    ["home", "家居收纳"],
    ["beauty", "美妆护肤"],
  ];
  for (const [category, keyword] of table) {
    const slot = materialSlotForCategory(category);
    assert.deepEqual(slot, { category, keyword });
    assert.equal(normalizeCategory(slot?.category), category, "归因品类必须过白名单");
  }
  assert.deepEqual(materialSlotForCategory(" FOOD "), { category: "food", keyword: "零食" });
  for (const bad of ["", "   ", "unknown", "../evil", "__proto__", null, undefined]) {
    assert.equal(materialSlotForCategory(bad), null, `非法品类必须返回 null：${String(bad)}`);
  }
});

test("物料位：materialSlotForChannel 优先合法 category > 静态 slug 映射 > 默认品类", () => {
  // 合法 category 永远优先于 slug 映射
  assert.deepEqual(materialSlotForChannel("sspai", "food"), {
    category: "food",
    keyword: "零食",
  });
  // 静态 slug 映射（非法/缺失 category 时生效）
  assert.deepEqual(materialSlotForChannel("sspai", ""), {
    category: "digital",
    keyword: "数码配件",
  });
  assert.deepEqual(materialSlotForChannel("youhui", null), { category: "food", keyword: "零食" });
  assert.deepEqual(materialSlotForChannel("tianya", undefined), {
    category: "home",
    keyword: "家居收纳",
  });
  assert.deepEqual(materialSlotForChannel("yaorao", "bogus"), {
    category: "beauty",
    keyword: "美妆护肤",
  });
  assert.deepEqual(materialSlotForChannel("xindruila", ""), {
    category: "baby",
    keyword: "母婴用品",
  });
  assert.deepEqual(materialSlotForChannel("guangmang", ""), {
    category: "food",
    keyword: "零食",
  });
  assert.deepEqual(materialSlotForChannel("baijia", ""), {
    category: "beauty",
    keyword: "美妆护肤",
  });
  assert.deepEqual(materialSlotForChannel("mogui", ""), {
    category: "appliance",
    keyword: "小家电",
  });

  // 未知 slug / 原型键回退默认，且原始 slug 绝不回显进 category 或 keyword
  const fallback = materialSlotForChannel("unknown-channel-slug", "not-a-category");
  assert.deepEqual(fallback, defaultMaterialSlot());
  assert.ok(!fallback.category.includes("unknown"));
  assert.ok(!fallback.keyword.includes("unknown"));
  assert.deepEqual(materialSlotForChannel("__proto__", ""), defaultMaterialSlot());
  assert.deepEqual(materialSlotForChannel(null, undefined), defaultMaterialSlot());
  assert.equal(normalizeCategory(fallback.category), "home");
});

test("物料位：defaultMaterialSlot 固定为 home 白名单品类并返回新对象", () => {
  assert.equal(DEFAULT_MATERIAL_CATEGORY, "home");
  const slot = defaultMaterialSlot();
  assert.equal(slot.category, "home");
  assert.equal(slot.keyword, "家居收纳");
  assert.equal(materialKeywordForCategory(slot.category), slot.keyword);
  assert.equal(normalizeCategory(slot.category), "home");

  slot.category = "food";
  assert.equal(defaultMaterialSlot().category, "home", "每次返回新对象，调用方改不到默认值");
});

/* ---------------- 确定性轮换 ---------------- */

test("物料轮换：rotateTbMaterialPicks 确定性、不重复、边界与空 seed 保持原顺序", () => {
  const picks = ["a", "b", "c", "d", "e"];
  assert.deepEqual(rotateTbMaterialPicks([], 3, "home:1"), []);
  assert.deepEqual(rotateTbMaterialPicks(picks, 0, "home:1"), []);
  assert.deepEqual(rotateTbMaterialPicks(picks, -2, "home:1"), []);
  assert.deepEqual(rotateTbMaterialPicks(picks, 3, ""), ["a", "b", "c"]);
  assert.deepEqual(rotateTbMaterialPicks(picks, 3, "   "), ["a", "b", "c"]);

  const first = rotateTbMaterialPicks(picks, 3, "channel:sspai:1");
  const second = rotateTbMaterialPicks(picks, 3, "channel:sspai:1");
  assert.deepEqual(first, second, "同 seed 必得同一结果");
  assert.equal(first.length, 3);
  assert.equal(new Set(first).size, 3, "结果不得重复");
  const start = picks.indexOf(first[0]);
  assert.ok(start >= 0);
  first.forEach((value, i) => {
    assert.equal(value, picks[(start + i) % picks.length], "必须是环形连续取数");
  });

  const all = rotateTbMaterialPicks(picks, 99, "post:42");
  assert.equal(all.length, picks.length, "count 超过长度最多返回全部，不重复");
  assert.deepEqual([...all].sort(), [...picks].sort());

  const starts = new Set(
    Array.from({ length: 12 }, (_, i) => rotateTbMaterialPicks(picks, 1, `p:${i}`)[0])
  );
  assert.ok(starts.size > 1, "不同 seed 应轮换出不同起点");

  assert.deepEqual(picks, ["a", "b", "c", "d", "e"], "不得修改入参数组");
});

/* ---------------- 失败日志脱敏 ---------------- */

test("物料精选：失败分支输出脱敏日志，不泄露密钥/签名/查询词且仍返回 []", async () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    const keyword = "脱敏测试-私密搜索词";
    const leaky = recordingTransport(() => {
      throw new Error(
        `app_key=${CONFIG.appKey}&q=${keyword}&sign=deadbeef&app_secret=${CONFIG.appSecret}`
      );
    });
    assert.deepEqual(
      await searchTbMaterials(keyword, {
        config: CONFIG,
        transport: leaky.transport,
        cached: noCache,
        rateLimit: allowAll,
      }),
      []
    );
    assert.ok(warn.mock.calls.length >= 1, "失败必须落诊断日志");
    const logged = warn.mock.calls.map((call) => String(call.arguments[0] ?? "")).join("\n");
    assert.ok(logged.includes("[tb-material]"), "固定前缀");
    assert.ok(!logged.includes(CONFIG.appSecret), "不得泄露 appSecret");
    assert.ok(!logged.includes(CONFIG.appKey), "不得泄露 appKey");
    assert.ok(!logged.includes(keyword), "不得泄露查询词");
    assert.ok(!logged.includes("deadbeef"), "不得泄露签名");
    assert.ok(!logged.includes("sign="), "不得打印请求参数");
  } finally {
    warn.mock.restore();
  }
});
