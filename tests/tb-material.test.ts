import test from "node:test";
import assert from "node:assert/strict";

import type { Transport, TransportRequest } from "../src/lib/jd-union.ts";
import {
  readTbMaterialConfig,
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
