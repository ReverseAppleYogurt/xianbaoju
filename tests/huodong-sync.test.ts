/**
 * 大促活动自动同步（huodong-sync）单元测试：纯离线，不联网。
 *
 * 覆盖：env 解析（开关/间隔非法值）、TB_ACTIVITY_URLS 解析、key 幂等 upsert
 * （is_active 不被复活、official 恒 1、platform 关键词命中）、JD/PDD/TB stub 转链
 * 成功与失败隔离、apply=false 零写库、runHuodongSyncIfDue 节流与未启用返回 null。
 * 用 :memory: 临时库挂成 db.ts 的 Store（同 tests/push-policy.test.ts 方式），测完清理。
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { register } from "node:module";
register("./support/loader.mjs", import.meta.url);

type SqlJsCompat = import("../src/lib/sqlite-driver.ts").SqlJsCompat;
type HuodongSyncDbDeps = import("../src/lib/huodong-sync.ts").HuodongSyncDbDeps;

const hs = await import("../src/lib/huodong-sync.ts");
const { runMigrations } = await import("../src/lib/migrations.ts");
const { SCHEMA_SQL } = await import("../src/lib/schema.ts");
const { openDatabase } = await import("../src/lib/sqlite-driver.ts");
const { TB_GENERAL_LINK_METHOD } = await import("../src/lib/tb-union.ts");

/* ---------------- 临时库挂载（照 push-policy.test.ts 的 useMemoryStore） ---------------- */

function openFreshDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  return db;
}

async function openMigratedDb(): Promise<SqlJsCompat> {
  const db = openFreshDb();
  await runMigrations(db as never);
  return db;
}

/** 把内存库挂成 db.ts 的 Store，让 huodong-sync 直接跑在迁移后的库上；返回还原函数 */
function useMemoryStore(db: SqlJsCompat): () => void {
  db.checkpoint = () => {};
  const g = globalThis as unknown as { __zhxb?: Promise<unknown> };
  const previous = g.__zhxb;
  const store = { db, compat: db, timer: null as ReturnType<typeof setTimeout> | null };
  g.__zhxb = Promise.resolve(store);
  return () => {
    if (store.timer) clearTimeout(store.timer);
    if (previous === undefined) delete g.__zhxb;
    else g.__zhxb = previous;
    db.close();
  };
}

function activityCount(db: SqlJsCompat): number {
  const row = db.raw.prepare("SELECT COUNT(*) AS n FROM activities").get() as { n: number };
  return Number(row.n);
}

function activityRow(db: SqlJsCompat, key: string): Record<string, unknown> | undefined {
  const stmt = db.raw.prepare("SELECT * FROM activities WHERE key = ?");
  const row = stmt.get(key) as Record<string, unknown> | undefined;
  (stmt as unknown as { finalize?: () => void }).finalize?.();
  return row;
}

/** 注入式 DB stub（同步 better-sqlite3 语义，模拟 node 直跑脚本将要传的 deps.db） */
function memoryDbDeps(db: SqlJsCompat): HuodongSyncDbDeps {
  return {
    one: (sql, params = []) => {
      const stmt = db.raw.prepare(sql);
      try {
        // better-sqlite3：reader=true 走 get 返回首行；写语句（INSERT/UPSERT）必须 run()
        if (stmt.reader) return stmt.get(...(params as never[]));
        stmt.run(...(params as never[]));
        return undefined;
      } finally {
        (stmt as unknown as { finalize?: () => void }).finalize?.();
      }
    },
    transaction: <T>(fn: () => T): T => db.raw.transaction(fn)(),
  };
}

/* ---------------- env 操作工具 ---------------- */

const ENV_KEYS = [
  "HUODONG_SYNC_ENABLED",
  "HUODONG_SYNC_INTERVAL_MIN",
  "HUODONG_SYNC_JD_POOL_IDS",
  "HUODONG_SYNC_JD_CHAOBU_MAX",
  "JD_ACTIVITY_URLS",
  "TB_ACTIVITY_URLS",
  "JD_UNION_ENABLED",
  "PDD_UNION_ENABLED",
  "TB_UNION_ENABLED",
];

async function withEnv<T>(
  env: Record<string, string | undefined>,
  fn: () => T | Promise<T>
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // env 恢复必须等 fn 完成后：同步恢复会让异步体内的后续 env 读取拿到旧值
    const result = await fn();
    return result;
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/* ---------------- stub 工厂 ---------------- */

const jdConfig = {
  appKey: "test-key",
  appSecret: "test-secret",
  pid: "test-pid",
  siteId: "1",
  positionId: "2",
  apiUrl: "https://api.jd.com/routerjson",
  sceneId: "1",
  timeoutMs: 1_000,
  maxRetries: 0,
  qps: 10,
  cacheTtlMs: 1_000,
  acceptOwnShortLink: true,
};

const pddConfig = {
  clientId: "test-client",
  clientSecret: "test-pdd-secret",
  pid: "test-pdd-pid",
  apiUrl: "https://gw-api.pinduoduo.com/api/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  timeoutMs: 1_000,
  qps: 10,
  cacheTtlMs: 1_000,
};

const tbConfig = {
  appKey: "test-tb-key",
  appSecret: "test-tb-secret",
  adzoneId: "123",
  session: "",
  apiUrl: "https://eco.taobao.com/router/rest",
  method: TB_GENERAL_LINK_METHOD,
  itemParam: "item_url",
  itemValue: "url" as const,
  timeoutMs: 1_000,
  qps: 50,
  cacheTtlMs: 1_000,
};

type Transport = (req: { url: string; body: string }) => Promise<{ status: number; text: string }>;

/** 按 360buy_param_json 里的 method/poolId 分流：活动查询 / 超补爆品 jingfen / 转链；记录收到的请求体供契约断言。
 * opts.chaobuJingfen 提供时，jingfen.query 返回该 fixture（超补爆品用例注入）；缺省回业务错误（默认池用例不产超补爆品行）。 */
function jdStubTransport(
  seen?: { biz: unknown[]; method: string[] },
  opts?: { chaobuJingfen?: unknown }
): Transport {
  return async (req) => {
    const params = new URLSearchParams(req.body);
    const method = params.get("method") ?? "";
    let biz: unknown = {};
    try {
      biz = JSON.parse(params.get("360buy_param_json") ?? "{}") as unknown;
    } catch {
      biz = {};
    }
    if (seen) seen.method.push(method);
    if (seen) seen.biz.push(biz);
    if (method === "jd.union.open.activity.query") {
      const poolId = (biz as { activityReq?: { poolId?: number } }).activityReq?.poolId;
      if (poolId === 11) {
        // 京享红包非大促期常态：业务 code=1002003「未查询到数据」→ 视为空列表成功
        return {
          status: 200,
          text: JSON.stringify({
            jd_union_open_activity_query_responce: {
              queryResult: JSON.stringify({ code: 1002003, message: "未查询到数据" }),
            },
          }),
        };
      }
      // 官方响应形态：responce → queryResult(字符串) → data[]（id/title/tag/advantage/urlPC）
      return {
        status: 200,
        text: JSON.stringify({
          jd_union_open_activity_query_responce: {
            queryResult: JSON.stringify({
              code: 200,
              totalCount: 2,
              data: [
                {
                  id: 1001,
                  title: "年货节主会场",
                  tag: "1",
                  advantage: "每满300减40",
                  urlPC: "https://pro.jd.com/mall/active/abc12345/",
                },
                {
                  id: 1002,
                  title: "无推广链脏数据",
                  tag: "2",
                  advantage: "秒杀直降",
                  urlPC: "https://pro.jd.com/mall/active/dirty9999/",
                },
              ],
            }),
          },
        }),
      };
    }
    if (method === "jd.union.open.goods.jingfen.query") {
      if (opts?.chaobuJingfen !== undefined) {
        return { status: 200, text: JSON.stringify(opts.chaobuJingfen) };
      }
      // 缺省：业务错误（默认池用例不产出超补爆品行，只多一条 chaobu skipped）
      return {
        status: 200,
        text: JSON.stringify({
          jd_union_open_goods_jingfen_query_responce: {
            queryResult: JSON.stringify({ code: 403, message: "无访问权限" }),
          },
        }),
      };
    }
    if (method === "jd.union.open.promotion.common.get") {
      const promotionBiz = biz as { promotionCodeReq?: { materialId?: string } };
      const materialId = promotionBiz.promotionCodeReq?.materialId ?? "";
      // materialId 含 dirty 的活动网关不给推广链：验证「拿不到推广链整条跳过」
      const data = materialId.includes("dirty")
        ? []
        : [{ clickURL: "https://union-click.jd.com/jx?d=test" }];
      return {
        status: 200,
        text: JSON.stringify({
          jd_union_open_promotion_common_get_responce: {
            queryResult: JSON.stringify({ code: 200, data }),
          },
        }),
      };
    }
    return { status: 200, text: "{}" };
  };
}

function pddStubTransport(payload: unknown): Transport {
  return async () => ({ status: 200, text: JSON.stringify(payload) });
}

/** 万能转链 stub：material_list → material_url_list 逐条回 coupon_short_url */
function tbStubTransport(target: string): Transport {
  return async (req) => {
    const params = new URLSearchParams(req.body);
    const materialList = (params.get("material_list") ?? "").split(",").filter(Boolean);
    return {
      status: 200,
      text: JSON.stringify({
        tbk_dg_general_link_convert_response: {
          data: {
            material_url_list: {
              material_url_list: materialList.map((material) => ({
                input_material_url: material,
                code: 0,
                link_info_dto: { coupon_short_url: target },
              })),
            },
          },
        },
      }),
    };
  };
}

const NOW_MS = new Date("2026-12-31T04:00:00Z").getTime();

/* ---------------- 用例 ---------------- */

test("huodongSyncEnabled：仅 '1' 开，默认关", () => {
  withEnv({ HUODONG_SYNC_ENABLED: undefined }, () => {
    assert.equal(hs.huodongSyncEnabled(), false);
  });
  withEnv({ HUODONG_SYNC_ENABLED: "1" }, () => {
    assert.equal(hs.huodongSyncEnabled(), true);
  });
  for (const bad of ["0", "true", " 1 x", "yes", ""]) {
    withEnv({ HUODONG_SYNC_ENABLED: bad }, () => {
      assert.equal(hs.huodongSyncEnabled(), false, `值 ${JSON.stringify(bad)} 必须视为关闭`);
    });
  }
});

test("huodongSyncIntervalMinutes：默认 360，非法回退默认，最小 15", () => {
  const cases: [string | undefined, number][] = [
    [undefined, 360],
    ["", 360],
    ["abc", 360],
    ["12.9x", 360],
    ["600", 600],
    ["10", 15],
    ["0", 15],
    ["-5", 15],
    ["30.7", 30],
  ];
  for (const [raw, want] of cases) {
    withEnv({ HUODONG_SYNC_INTERVAL_MIN: raw }, () => {
      assert.equal(hs.huodongSyncIntervalMinutes(), want, `输入 ${String(raw)} 应得 ${want}`);
    });
  }
});

test("huodongJdPoolIds：默认 1,2,11（11=京享红包）；非法回退默认；去重", () => {
  withEnv({ HUODONG_SYNC_JD_POOL_IDS: undefined }, () => {
    assert.deepEqual(hs.huodongJdPoolIds(), [1, 2, 11]);
  });
  withEnv({ HUODONG_SYNC_JD_POOL_IDS: "3" }, () => {
    assert.deepEqual(hs.huodongJdPoolIds(), [3]);
  });
  withEnv({ HUODONG_SYNC_JD_POOL_IDS: "5, 5,7" }, () => {
    assert.deepEqual(hs.huodongJdPoolIds(), [5, 7]);
  });
  withEnv({ HUODONG_SYNC_JD_POOL_IDS: "abc,," }, () => {
    assert.deepEqual(hs.huodongJdPoolIds(), [1, 2, 11]);
  });
});

test("parseTbActivityUrls：换行/分号分隔、标题兜底、非法 URL 过滤", () => {
  const parsed = hs.parseTbActivityUrls(
    [
      "年货节|https://s.click.taobao.com/t?x=1",
      "双11|https://uland.taobao.com/coupon?x=2",
      "|||",
      "broken https://[bad",
    ].join("\n")
  );
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((entry) => entry.title),
    ["年货节", "双11"]
  );
  // 分号同样是合法条目分隔符
  const semicolon = hs.parseTbActivityUrls(
    "双12|https://uland.taobao.com/z;https://s.click.taobao.com/t?y=3"
  );
  assert.deepEqual(
    semicolon.map((entry) => entry.title),
    ["双12", "淘宝·官方活动2"]
  );
  // 缺标题：淘宝·官方活动 + 序号兜底
  const noTitle = hs.parseTbActivityUrls(
    "https://s.click.taobao.com/t?x=1\nhttps://uland.taobao.com/y"
  );
  assert.deepEqual(
    noTitle.map((entry) => entry.title),
    ["淘宝·官方活动1", "淘宝·官方活动2"]
  );
  // 空 / 全非法 → 空列表
  assert.deepEqual(hs.parseTbActivityUrls(""), []);
  assert.deepEqual(hs.parseTbActivityUrls("not-a-url"), []);
  // http 也接受（活动链接可能是 http）
  const http = hs.parseTbActivityUrls("x|http://s.click.taobao.com/t?x=1");
  assert.equal(http.length, 1);
});

test("upsertHuodongPlan：key 幂等不新增行，is_active 不被复活，official 恒 1", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const item = (title: string, url: string) => ({
      platform: "jd" as const,
      platformName: "京东",
      key: "auto-huodong:jd:1001",
      title,
      url,
      content: "正文",
      startAt: "2026-12-31 12:00:00",
      endAt: "2027-01-01 12:00:00",
    });
    await hs.upsertHuodongPlan(
      [item("年货节主会场", "https://union-click.jd.com/jx?d=a")],
      memoryDbDeps(db)
    );
    assert.equal(activityCount(db), 1);
    const first = activityRow(db, "auto-huodong:jd:1001");
    assert.equal(first?.official, 1);
    assert.equal(first?.is_active, 1);
    assert.equal(first?.platform, "京东");

    // 后台手动下架
    db.raw.exec("UPDATE activities SET is_active = 0 WHERE key = 'auto-huodong:jd:1001'");

    // 同 key 二次 upsert：不新增行、更新标题与 URL、is_active 保持 0、official 保持 1
    await hs.upsertHuodongPlan(
      [item("年货节主会场（更新）", "https://union-click.jd.com/jx?d=b")],
      memoryDbDeps(db)
    );
    assert.equal(activityCount(db), 1, "同 key 二次 upsert 不得新增行");
    const second = activityRow(db, "auto-huodong:jd:1001");
    assert.equal(second?.title, "年货节主会场（更新）");
    assert.equal(second?.url, "https://union-click.jd.com/jx?d=b");
    assert.equal(second?.is_active, 0, "同步绝不复活后台手动下架的活动");
    assert.equal(second?.official, 1, "official 恒为 1");
    assert.equal(second?.start_at, "2026-12-31 12:00:00");
  } finally {
    restore();
  }
});

test("platform 关键词命中 /huodong 的 PLATFORM_KEYWORDS 分类（京东/拼多多/淘宝）", () => {
  // 与 src/app/(site)/huodong/page.tsx 的 PLATFORM_KEYWORDS 同口径：
  // jd:["京","jd"], taobao:["淘","tb","taobao","天猫","tmall"], pdd:["拼","pdd","百亿补贴"]
  const keywords: Record<string, string[]> = {
    jd: ["京", "jd"],
    taobao: ["淘", "tb", "taobao", "天猫", "tmall"],
    pdd: ["拼", "pdd", "百亿补贴"],
  };
  for (const platform of ["京东", "拼多多", "淘宝"] as const) {
    const matched = Object.entries(keywords).filter(([, words]) =>
      words.some((word) => platform.toLowerCase().includes(word))
    );
    assert.equal(matched.length, 1, `${platform} 必须恰好命中一个分类`);
    assert.equal(
      matched[0][0],
      platform === "京东" ? "jd" : platform === "淘宝" ? "taobao" : "pdd"
    );
  }
});

test("runHuodongSyncOnce：JD/PDD/TB stub 转链成功，三平台计划齐备", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        HUODONG_SYNC_JD_POOL_IDS: "1",
        TB_ACTIVITY_URLS: "年货节淘会场|https://s.click.taobao.com/t?src=1",
      },
      () =>
        hs.runHuodongSyncOnce({
          deps: {
            nowMs: NOW_MS,
            jd: { config: jdConfig, transport: jdStubTransport() as never },
            pdd: {
              config: pddConfig,
              transport: pddStubTransport({
                // 官方响应形态：rp_promotion_url_generate_response.url_list[]
                rp_promotion_url_generate_response: {
                  url_list: [
                    {
                      url: "https://mobile.yangkeduo.com/proxy/api/c/activity.html?pid=test",
                      short_url: "https://p.pinduoduo.com/abc",
                      mobile_url: "https://mobile.yangkeduo.com/proxy/api/c/mobile.html?pid=test",
                    },
                  ],
                },
              }),
            },
            tb: {
              config: tbConfig,
              transport: tbStubTransport("https://s.click.taobao.com/t?converted=1") as never,
            },
          },
        })
    );
    assert.equal(result.applied, false, "默认 dry-run 不落库");
    assert.equal(result.jd.converted, 1, "JD 只有拿到推广链的活动计入 converted");
    assert.equal(result.jd.fetched, 2, "JD fetched 统计含被跳过的脏数据");
    assert.ok(result.jd.skipped.some((reason) => reason.includes("jd_no_promo:1002")));
    assert.equal(result.pdd.converted, 1);
    assert.equal(result.tb.converted, 1);

    const keys = result.plan.map((item) => item.key);
    assert.deepEqual(keys.sort(), [
      "auto-huodong:jd:1001",
      "auto-huodong:pdd:chan-1",
      `auto-huodong:tb:${crypto.createHash("sha1").update("https://s.click.taobao.com/t?src=1", "utf8").digest("hex").slice(0, 16)}`,
    ]);
    const platforms = result.plan.map((item) => item.platformName);
    assert.ok(platforms.includes("京东"));
    assert.ok(platforms.includes("拼多多"));
    assert.ok(platforms.includes("淘宝"));
    // 时间缺省：JD/PDD 以 now 起、+24h 止；TB +7d
    const jdItem = result.plan.find((item) => item.platform === "jd");
    assert.equal(jdItem?.startAt, "2026-12-31 12:00:00");
    const pddItem = result.plan.find((item) => item.platform === "pdd");
    assert.equal(pddItem?.endAt, "2027-01-01 12:00:00");
    const tbItem = result.plan.find((item) => item.platform === "tb");
    assert.equal(tbItem?.endAt, "2027-01-07 12:00:00");
    assert.equal(activityCount(db), 0, "dry-run 不得写库");
  } finally {
    restore();
  }
});

test("runHuodongSyncOnce(apply:true)：落库且 upserted 计数正确", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        HUODONG_SYNC_JD_POOL_IDS: "1",
        // 注意：转链结果有全局缓存，这里用与上一用例不同的输入 URL，避免命中旧缓存
        TB_ACTIVITY_URLS: "年货节淘会场|https://s.click.taobao.com/t?src=8",
      },
      () =>
        hs.runHuodongSyncOnce({
          apply: true,
          deps: {
            nowMs: NOW_MS,
            jd: { config: jdConfig, transport: jdStubTransport() as never },
            pdd: {
              config: pddConfig,
              transport: pddStubTransport({
                error_response: { error_code: "40004", sub_msg: "权限不足" },
              }),
            },
            tb: {
              config: tbConfig,
              transport: tbStubTransport("https://uland.taobao.com/coupon?converted=1") as never,
            },
          },
        })
    );
    assert.equal(result.applied, true);
    assert.equal(result.jd.upserted, 1);
    assert.equal(result.pdd.upserted, 0, "PDD 网关报错记 skipped，不落库");
    assert.equal(result.tb.upserted, 1);
    assert.ok(result.pdd.skipped.some((reason) => reason.startsWith("pdd_gateway:")));
    assert.equal(activityCount(db), 2);
    const tbRow = activityRow(db, result.plan.find((item) => item.platform === "tb")?.key ?? "");
    assert.equal(tbRow?.official, 1);
    assert.equal(tbRow?.url, "https://uland.taobao.com/coupon?converted=1");
    // TB 只取成功转出 s.click/uland 的条目：转出目标已替换为 uland
  } finally {
    restore();
  }
});

test("失败隔离：JD transport 抛错不影响 PDD/TB，也不拖垮调用方", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        HUODONG_SYNC_JD_POOL_IDS: "1",
        TB_ACTIVITY_URLS: "双12淘会场|https://uland.taobao.com/x?src=2",
      },
      () =>
        hs.runHuodongSyncOnce({
          deps: {
            nowMs: NOW_MS,
            jd: {
              config: jdConfig,
              transport: (async () => {
                throw new Error("network down");
              }) as never,
            },
            pdd: {
              config: pddConfig,
              transport: pddStubTransport({
                pdd_ddk_rp_prom_url_generate_response: {
                  rp_promotion_url_generate_response: {
                    url_list: [{ mobile_url: "https://mobile.yangkeduo.com/mall_page.html?pid=p" }],
                  },
                },
              }),
            },
            tb: {
              config: tbConfig,
              transport: tbStubTransport("https://s.click.taobao.com/t?ok=1") as never,
            },
          },
        })
    );
    assert.ok(
      result.jd.skipped.some((reason) => reason.startsWith("pool_1:")),
      "JD 失败记 skipped"
    );
    assert.equal(result.jd.converted, 0);
    assert.equal(result.pdd.converted, 1, "PDD 不受 JD 失败影响");
    assert.equal(result.tb.converted, 1, "TB 不受 JD 失败影响");
    assert.equal(activityCount(db), 0);
  } finally {
    restore();
  }
});

test("TB 转链失败该条跳过：非 s.click/uland 目标不计入 converted", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        TB_ACTIVITY_URLS: "a|https://s.click.taobao.com/t?x=1\nb|https://s.click.taobao.com/t?x=2",
      },
      () =>
        hs.runHuodongSyncOnce({
          deps: {
            nowMs: NOW_MS,
            tb: {
              config: tbConfig,
              transport: tbStubTransport("https://www.taobao.com/not-promo") as never,
            },
          },
        })
    );
    assert.equal(result.tb.converted, 0);
    assert.equal(result.tb.fetched, 2);
    assert.ok(result.tb.skipped.length >= 2, "两条都因目标非 s.click/uland 被跳过");
    assert.equal(activityCount(db), 0);
  } finally {
    restore();
  }
});

test("runHuodongSyncOnce：全部平台未配置 → skipped 且零写库", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        JD_UNION_ENABLED: undefined,
        PDD_UNION_ENABLED: undefined,
        TB_UNION_ENABLED: undefined,
        TB_ACTIVITY_URLS: "x|https://s.click.taobao.com/t?x=1",
      },
      () => hs.runHuodongSyncOnce({ deps: { nowMs: NOW_MS } })
    );
    assert.ok(result.jd.skipped.includes("jd_union_not_configured"));
    assert.ok(result.pdd.skipped.includes("pdd_union_not_configured"));
    assert.ok(result.tb.skipped.includes("tb_union_not_configured"));
    assert.equal(result.plan.length, 0);
    assert.equal(activityCount(db), 0);
  } finally {
    restore();
  }
});

test("runHuodongSyncIfDue：未启用返回 null；未到间隔返回 null；到点跑一轮", async () => {
  const savedState = (globalThis as unknown as { __zhxbHuodongSyncState?: unknown })
    .__zhxbHuodongSyncState;
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    // 未启用：立即 null，零副作用
    await withEnv({ HUODONG_SYNC_ENABLED: undefined }, async () => {
      assert.equal(await hs.runHuodongSyncIfDue({ deps: { nowMs: NOW_MS } }), null);
    });
    assert.equal(
      (globalThis as unknown as { __zhxbHuodongSyncState?: unknown }).__zhxbHuodongSyncState,
      undefined,
      "未启用时不得写节流状态"
    );

    await withEnv({ HUODONG_SYNC_ENABLED: "1" }, async () => {
      hs.resetHuodongSyncThrottleForTest();
      const first = await hs.runHuodongSyncIfDue({ deps: { nowMs: NOW_MS } });
      assert.ok(first, "启用且无节流记录时必须跑一轮");
      assert.equal(first?.applied, false);
      // 同一时刻再来一轮：间隔未到 → null
      const second = await hs.runHuodongSyncIfDue({ deps: { nowMs: NOW_MS } });
      assert.equal(second, null, "未到 HUODONG_SYNC_INTERVAL_MIN 间隔应返回 null");
      // 超过间隔（默认 360 分钟）后再次触发
      const third = await hs.runHuodongSyncIfDue({
        deps: { nowMs: NOW_MS + 361 * 60_000 },
      });
      assert.ok(third, "超过间隔应再次执行");
    });
  } finally {
    hs.resetHuodongSyncThrottleForTest();
    if (savedState !== undefined) {
      (globalThis as unknown as { __zhxbHuodongSyncState?: unknown }).__zhxbHuodongSyncState =
        savedState;
    }
    restore();
  }
});

test("huodongTbKey：sha1 前 16 位，同 URL 稳定、不同 URL 不同", () => {
  const a = hs.huodongTbKey("https://s.click.taobao.com/t?x=1");
  assert.equal(a, hs.huodongTbKey("https://s.click.taobao.com/t?x=1"));
  assert.match(a, /^auto-huodong:tb:[0-9a-f]{16}$/);
  assert.notEqual(a, hs.huodongTbKey("https://s.click.taobao.com/t?x=2"));
});

test("parseJdActivityQuery：官方字段（id/tag枚举/advantage/毫秒起止）取值", () => {
  const payload = {
    jd_union_open_activity_query_responce: {
      queryResult: JSON.stringify({
        code: 200,
        totalCount: 1,
        data: [
          {
            id: 7,
            title: "618主会场",
            tag: "1",
            advantage: "跨店满减",
            startTime: NOW_MS,
            endTime: NOW_MS + 3 * 3_600_000,
            urlPC: "https://pro.jd.com/mall/active/xyz789/",
          },
        ],
      }),
    },
  };
  const parsed = hs.parseJdActivityQuery(payload);
  assert.equal(parsed.code, 200);
  assert.equal(parsed.items.length, 1);
  const item = parsed.items[0];
  assert.equal(item?.id, "7", "官方主字段是 id");
  assert.equal(item?.tag, "大促活动", "tag 枚举 1/2/3 转可读文案");
  assert.equal(item?.benefit, "跨店满减", "利益点主字段是 advantage");
  assert.equal(item?.startAt, "2026-12-31 12:00:00", "毫秒时间戳按东八区 stamp 落库");
  assert.equal(item?.endAt, "2026-12-31 15:00:00");
  assert.equal(item?.url, "https://pro.jd.com/mall/active/xyz789/");
});

test("请求体契约对齐官方文档：JD activityReq.pageIndex/poolId，PDD p_id_list 数组", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const jdSeen: { biz: unknown[]; method: string[] } = { biz: [], method: [] };
    const pddBodies: URLSearchParams[] = [];
    const result = await withEnv({ HUODONG_SYNC_JD_POOL_IDS: "1,2" }, () =>
      hs.runHuodongSyncOnce({
        deps: {
          nowMs: NOW_MS,
          jd: { config: jdConfig, transport: jdStubTransport(jdSeen) as never },
          pdd: {
            config: pddConfig,
            transport: (async (req: { body: string }) => {
              pddBodies.push(new URLSearchParams(req.body));
              return {
                status: 200,
                text: JSON.stringify({
                  rp_promotion_url_generate_response: {
                    url_list: [{ url: "https://mobile.yangkeduo.com/proxy/api/c/x.html?pid=p" }],
                  },
                }),
              };
            }) as never,
          },
        },
      })
    );
    // JD：逐 poolId 一条 activity.query；业务参数包在 activityReq，分页是 pageIndex（不是 page/pagination）
    const activityQueries = jdSeen.biz.filter(
      (biz, index) => jdSeen.method[index] === "jd.union.open.activity.query"
    );
    assert.equal(activityQueries.length, 2, "poolIds=1,2 → 两条活动查询");
    for (const [index, biz] of activityQueries.entries()) {
      const body = biz as { activityReq?: Record<string, unknown> };
      assert.ok(body.activityReq, "360buy_param_json 必须包 activityReq");
      assert.equal(body.activityReq?.pageIndex, 1);
      assert.equal(body.activityReq?.pageSize, 20);
      assert.equal(body.activityReq?.poolId, index + 1);
      assert.ok(!("pagination" in body), "不得出现旧 pagination 包裹（生产 code_400 根因）");
      assert.ok(!("page" in (body.activityReq ?? {})), "分页字段是 pageIndex 不是 page");
    }
    // PDD：p_id_list 为 JSON 数组（长度 1），不得发单值 p_id；channel_type=-1 合法；generate_short_url
    assert.equal(pddBodies.length, 1);
    const pddParams = pddBodies[0];
    assert.equal(pddParams.get("type"), "pdd.ddk.rp.prom.url.generate");
    assert.equal(pddParams.get("p_id_list"), JSON.stringify(["test-pdd-pid"]));
    assert.ok(!pddParams.has("p_id"), "单值 p_id 必须移除（生产 21002「p_id_list 不能为空」根因）");
    assert.equal(pddParams.get("channel_type"), "-1");
    assert.equal(pddParams.get("generate_short_url"), "true");
    const custom = JSON.parse(pddParams.get("custom_parameters") ?? "{}") as { uid?: string };
    assert.ok(custom.uid, "custom_parameters 必须带 uid 备案归因");
    // 从官方 url_list[].url 主路径取到推广链
    assert.equal(result.pdd.converted, 1);
    assert.equal(
      result.plan.find((item) => item.platform === "pdd")?.url,
      "https://mobile.yangkeduo.com/proxy/api/c/x.html?pid=p"
    );
    assert.equal(activityCount(db), 0);
  } finally {
    restore();
  }
});

test('huodongJdChaobuMax：默认 10；非法回退默认；clamp 0..50；"0" 关闭', () => {
  const cases: [string | undefined, number][] = [
    [undefined, 10],
    ["", 10],
    ["abc", 10],
    ["8.9x", 10],
    ["10", 10],
    ["3.7", 3],
    ["0", 0],
    ["-5", 0],
    ["60", 50],
    ["50", 50],
  ];
  for (const [raw, want] of cases) {
    withEnv({ HUODONG_SYNC_JD_CHAOBU_MAX: raw }, () => {
      assert.equal(hs.huodongJdChaobuMax(), want, `输入 ${String(raw)} 应得 ${want}`);
    });
  }
});

test("parseJdActivityUrls：与 TB 同构（换行/分号分隔、中文兜底标题、非法 URL 过滤）", () => {
  const parsed = hs.parseJdActivityUrls(
    [
      "奖励活动|https://union.jd.com/a?x=1",
      "京享红包|https://union.jd.com/b?x=2",
      "|||",
      "broken https://[bad",
    ].join("\n")
  );
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((entry) => entry.title),
    ["奖励活动", "京享红包"]
  );
  // 分号同样是合法条目分隔符；缺标题用「京东·官方活动」+序号兜底
  const semicolon = hs.parseJdActivityUrls(
    "双12|https://union.jd.com/z;https://union.jd.com/t?y=3"
  );
  assert.deepEqual(
    semicolon.map((entry) => entry.title),
    ["双12", "京东·官方活动2"]
  );
  const noTitle = hs.parseJdActivityUrls("https://union.jd.com/a\nhttps://union.jd.com/b");
  assert.deepEqual(
    noTitle.map((entry) => entry.title),
    ["京东·官方活动1", "京东·官方活动2"]
  );
  // 空 / 全非法 → 空列表；http 也接受
  assert.deepEqual(hs.parseJdActivityUrls(""), []);
  assert.deepEqual(hs.parseJdActivityUrls("not-a-url"), []);
  assert.equal(hs.parseJdActivityUrls("x|http://union.jd.com/a").length, 1);
});

test("runHuodongSyncOnce：poolId=11 1002003 视为空成功；超补爆品/人工链接产出行并落库", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const base = jdStubTransport();
    const chaobuFixture = {
      jd_union_open_goods_jingfen_query_responce: {
        queryResult: JSON.stringify({
          code: 200,
          data: [
            {
              skuName: "超补爆品甲",
              materialUrl: "https://jingfen.jd.com/detail/chaobu111",
              priceInfo: { lowestPrice: 99.9, lowestCouponPrice: 89 },
              commissionInfo: { commissionShare: 20.5, commission: 5.3 },
              itemId: "10086",
              skuId: null,
            },
            {
              // itemId 缺失（skuId 亦 null）→ key 回退 sha1(materialUrl)
              skuName: "超补爆品乙缺itemId",
              materialUrl: "https://jingfen.jd.com/detail/chaobu222",
              priceInfo: { lowestPrice: 49 },
              commissionInfo: { commissionShare: 10.1, commission: 2.2 },
            },
          ],
        }),
      },
    };
    const transport: Transport = async (req) => {
      const params = new URLSearchParams(req.body);
      if ((params.get("method") ?? "") === "jd.union.open.goods.jingfen.query") {
        return { status: 200, text: JSON.stringify(chaobuFixture) };
      }
      return base(req);
    };
    const manUrl = "https://union.jd.com/activity/man111";
    const result = await withEnv(
      {
        HUODONG_SYNC_JD_POOL_IDS: "11",
        HUODONG_SYNC_JD_CHAOBU_MAX: "10",
        JD_ACTIVITY_URLS: `奖励活动|${manUrl}`,
        TB_ACTIVITY_URLS: undefined,
      },
      () =>
        hs.runHuodongSyncOnce({
          apply: true,
          deps: { nowMs: NOW_MS, jd: { config: jdConfig, transport: transport as never } },
        })
    );
    // 京享红包 poolId=11 非大促期 code=1002003：不报错、不进 skipped
    assert.ok(!result.jd.skipped.some((reason) => reason.includes("pool_11")));
    assert.ok(!result.jd.skipped.some((reason) => reason.startsWith("chaobu_no_promo")));
    // 超补爆品：两条候选（skuName/materialUrl 齐）→ fetched 2；两条都转链成功
    const chaoItems = result.plan.filter((item) => item.key.startsWith("auto-huodong:jd-chao:"));
    assert.equal(chaoItems.length, 2);
    assert.deepEqual(
      chaoItems.map((item) => item.key).sort(),
      [
        "auto-huodong:jd-chao:10086",
        `auto-huodong:jd-chao:${crypto
          .createHash("sha1")
          .update("https://jingfen.jd.com/detail/chaobu222", "utf8")
          .digest("hex")
          .slice(0, 16)}`,
      ].sort()
    );
    for (const item of chaoItems) {
      assert.ok(item.title.startsWith("京东超补爆品｜"), `title 前缀不符：${item.title}`);
      assert.ok(!item.title.includes("佣金"), "title 不得出现佣金字样");
      assert.ok(
        !item.content.includes("佣金比例"),
        "content 不得出现佣金比例（价格可见、佣金不外显）"
      );
      assert.ok(!item.content.includes("20.5") && !item.content.includes("5.3"));
      assert.ok(
        item.content.includes("券后价 ¥") || item.content.includes("补贴价 ¥"),
        "必须有价格行（券后价或补贴价）"
      );
    }
    // 券后价分支：甲有 lowestCouponPrice → 优先「券后价 ¥」；乙无 → 回落「补贴价 ¥」
    const chaoA = result.plan.find((item) => item.key === "auto-huodong:jd-chao:10086");
    assert.ok(chaoA?.content.includes("券后价 ¥89"), "lowestCouponPrice 存在时必须走券后价分支");
    assert.ok(!chaoA?.content.includes("佣金比例"));
    const chaoB = result.plan.find(
      (item) => item.key.startsWith("auto-huodong:jd-chao:") && item.key !== chaoA?.key
    );
    assert.ok(chaoB?.content.includes("补贴价 ¥49"), "无 lowestCouponPrice 时回落补贴价分支");
    // 全量 plan 断言（覆盖 JD/PDD/TB 共用的 buildHuodongContent）：正文不含推广声明与佣金字样
    for (const item of result.plan) {
      assert.ok(
        !item.content.includes("含推广链接"),
        `content 不得出现含推广链接声明（key=${item.key}）`
      );
      assert.ok(
        !item.content.includes("联盟佣金"),
        `content 不得出现联盟佣金表述（key=${item.key}）`
      );
    }
    assert.equal(result.jd.fetched, 3, "fetched = 超补爆品 2 + 人工链接 1");
    assert.equal(result.jd.converted, 3, "converted = 超补爆品 2 + 人工链接 1");
    // 人工活动链接：auto-huodong:jd-man:<sha1(url) 前 16 位>，标题入库
    const manItems = result.plan.filter((item) => item.key.startsWith("auto-huodong:jd-man:"));
    assert.equal(manItems.length, 1);
    assert.equal(manItems[0]?.key, hs.huodongJdManKey(manUrl));
    assert.equal(manItems[0]?.title, "奖励活动");
    assert.match(manItems[0]?.url ?? "", /^https:\/\/(union-click\.jd\.com|u\.jd\.com|3\.cn)\//);
    // apply:true 落库：platformName 仍是「京东」（/huodong 分类命中不变）
    assert.equal(activityCount(db), 3);
    const chaoRow = activityRow(db, "auto-huodong:jd-chao:10086");
    assert.equal(chaoRow?.platform, "京东");
    assert.equal(chaoRow?.official, 1);
    assert.equal(chaoRow?.is_active, 1);
    const manRow = activityRow(db, hs.huodongJdManKey(manUrl));
    assert.equal(manRow?.platform, "京东");
  } finally {
    restore();
  }
});

test("huodongJdManKey：sha1 前 16 位，硬编码期望值锚定（防实现漂移）", () => {
  // sha1("https://union.jd.com/activity/man111") hex 前 16 位 = fc6cada45afb7e47（预计算，非运行时求值）
  assert.equal(
    hs.huodongJdManKey("https://union.jd.com/activity/man111"),
    "auto-huodong:jd-man:fc6cada45afb7e47"
  );
});

test("runHuodongSyncOnce：HUODONG_SYNC_JD_CHAOBU_MAX 截断 jingfen 候选为前 N 条", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const base = jdStubTransport();
    const transport: Transport = async (req) => {
      const params = new URLSearchParams(req.body);
      if ((params.get("method") ?? "") === "jd.union.open.goods.jingfen.query") {
        // 两条合法候选；max=1 只允许采集第一条（佣金比例降序取前 N）
        return {
          status: 200,
          text: JSON.stringify({
            jd_union_open_goods_jingfen_query_responce: {
              queryResult: JSON.stringify({
                code: 200,
                data: [
                  {
                    skuName: "超补爆品甲",
                    materialUrl: "https://jingfen.jd.com/detail/chaobu111",
                    priceInfo: { lowestPrice: 99.9 },
                    commissionInfo: { commissionShare: 20.5 },
                    itemId: "10086",
                  },
                  {
                    skuName: "超补爆品乙",
                    materialUrl: "https://jingfen.jd.com/detail/chaobu222",
                    priceInfo: { lowestPrice: 49 },
                    commissionInfo: { commissionShare: 10.1 },
                    itemId: "10087",
                  },
                ],
              }),
            },
          }),
        };
      }
      return base(req);
    };
    const result = await withEnv(
      {
        // poolId=11 非大促期回 1002003（空列表），保证 fetched/converted 只统计超补爆品
        HUODONG_SYNC_JD_POOL_IDS: "11",
        HUODONG_SYNC_JD_CHAOBU_MAX: "1",
        TB_ACTIVITY_URLS: undefined,
        JD_ACTIVITY_URLS: undefined,
      },
      () =>
        hs.runHuodongSyncOnce({
          deps: { nowMs: NOW_MS, jd: { config: jdConfig, transport: transport as never } },
        })
    );
    const chaoItems = result.plan.filter((item) => item.key.startsWith("auto-huodong:jd-chao:"));
    assert.equal(chaoItems.length, 1, "max=1 时必须只采集 1 条（pageSize=20 不得全量透传）");
    assert.equal(chaoItems[0]?.key, "auto-huodong:jd-chao:10086");
    assert.equal(result.jd.fetched, 1, "fetched 随截断后的候选计数");
    assert.equal(result.jd.converted, 1);
  } finally {
    restore();
  }
});

test("runHuodongSyncOnce：HUODONG_SYNC_JD_CHAOBU_MAX=0 关闭超补爆品采集", async () => {
  const db = await openMigratedDb();
  const restore = useMemoryStore(db);
  try {
    const result = await withEnv(
      {
        HUODONG_SYNC_JD_CHAOBU_MAX: "0",
        TB_ACTIVITY_URLS: undefined,
        JD_ACTIVITY_URLS: undefined,
      },
      () =>
        hs.runHuodongSyncOnce({
          deps: {
            nowMs: NOW_MS,
            jd: {
              config: jdConfig,
              transport: jdStubTransport() as never,
            },
          },
        })
    );
    assert.ok(!result.plan.some((item) => item.key.startsWith("auto-huodong:jd-chao:")));
    assert.ok(!result.jd.skipped.some((reason) => reason.startsWith("chaobu")));
  } finally {
    restore();
  }
});
