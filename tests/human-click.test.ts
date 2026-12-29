/**
 * 真人点击判据回归：临时库 + 假推广链，不依赖联盟凭据、不联网。
 *
 * 覆盖点击侧行为窗口纯函数/模式、trackClick 的 clean 与 crawler 旁路双写、
 * closeStore 清理，以及 OAuth 回调成功写 login 事件（用最小 loader 桩隔离 Next 运行态）。
 * 沿用 jump.test.ts 的 fixture 方式：DB_PATH 在 import 之前指向临时库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { register } from "node:module";

import { invalidateReadCache } from "../src/lib/cache.ts";

register("./support/loader.mjs", import.meta.url);

type CollectModule = typeof import("../src/lib/stat-collect.ts");
type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");
type StatModule = typeof import("../src/lib/stat.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-human-click-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let collect: CollectModule;
let db: DbModule;
let queries: QueriesModule;
let stat: StatModule;
const savedEnv: Record<string, string | undefined> = {};

const CLICK_BEHAVIOR_ENV_KEYS = [
  "CLICK_BEHAVIOR_MODE",
  "CLICK_BEHAVIOR_MAX_CLICKS",
  "CLICK_BEHAVIOR_WINDOW_MS",
  "CLICK_BEHAVIOR_MAP_CAP",
] as const;

before(async () => {
  for (const key of [
    "DB_PATH",
    "SEED_DEMO",
    "STAT_VISITOR_SALT",
    "TZ_OFFSET",
    "ADMIN_ALLOWED_IPS",
    ...CLICK_BEHAVIOR_ENV_KEYS,
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  process.env.STAT_VISITOR_SALT = "test-human-click-salt";
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  delete process.env.ADMIN_ALLOWED_IPS;
  for (const key of CLICK_BEHAVIOR_ENV_KEYS) delete process.env[key];
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  collect = await import("../src/lib/stat-collect.ts");
  queries = await import("../src/lib/queries.ts");
  stat = await import("../src/lib/stat.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const g = globalThis as unknown as Record<string, unknown>;

async function withClickBehaviorEnv<T>(
  values: Partial<Record<(typeof CLICK_BEHAVIOR_ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of CLICK_BEHAVIOR_ENV_KEYS) saved[key] = process.env[key];
  const savedMap = g.__zhxbClickBehavior;
  try {
    delete g.__zhxbClickBehavior;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete g.__zhxbClickBehavior;
    if (savedMap !== undefined) g.__zhxbClickBehavior = savedMap;
  }
}

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  invalidateReadCache();
  await db.getStore();
}

async function freshMonetizedFixture(): Promise<{ linkId: number; postId: number }> {
  await freshDb();
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES ('human-click-deals', '测试优惠', '[优惠]', '#f00')`
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'human-click test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, 'https://u.jd.com/abc12345', 'https://item.jd.com/100000.html', '去京东购买', 'jd')`,
    [postId]
  );
  return { linkId, postId };
}

async function clickCounters(linkId: number, postId: number) {
  return db.one<{
    clicks: number;
    clicksClean: number;
    pv: number;
    pvClean: number;
  }>(
    `SELECT l.clicks, l.clicks_clean AS clicksClean, p.pv, p.pv_clean AS pvClean
       FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [linkId, postId]
  );
}

test("clickBehaviorConfig：默认 enforce/15/60s/10000，非法值回退且阈值不低于下限", async () => {
  await withClickBehaviorEnv(
    {
      CLICK_BEHAVIOR_MODE: undefined,
      CLICK_BEHAVIOR_MAX_CLICKS: undefined,
      CLICK_BEHAVIOR_WINDOW_MS: undefined,
      CLICK_BEHAVIOR_MAP_CAP: undefined,
    },
    () => {
      assert.deepEqual(collect.clickBehaviorConfig(), {
        mode: "enforce",
        maxClicks: 15,
        windowMs: 60_000,
        mapCap: 10_000,
      });
    }
  );

  await withClickBehaviorEnv(
    {
      CLICK_BEHAVIOR_MODE: "observe",
      CLICK_BEHAVIOR_MAX_CLICKS: "5",
      CLICK_BEHAVIOR_WINDOW_MS: "2000",
      CLICK_BEHAVIOR_MAP_CAP: "250",
    },
    () => {
      assert.deepEqual(collect.clickBehaviorConfig(), {
        mode: "observe",
        maxClicks: 5,
        windowMs: 2000,
        mapCap: 250,
      });
    }
  );

  for (const bad of ["", "abc", "1.5", "0", "1", "-3", "9007199254740992"]) {
    await withClickBehaviorEnv(
      {
        CLICK_BEHAVIOR_MODE: "invalid-mode",
        CLICK_BEHAVIOR_MAX_CLICKS: bad,
        CLICK_BEHAVIOR_WINDOW_MS: bad,
        CLICK_BEHAVIOR_MAP_CAP: bad,
      },
      () => {
        assert.deepEqual(collect.clickBehaviorConfig(), {
          mode: "enforce",
          maxClicks: 15,
          windowMs: 60_000,
          mapCap: 10_000,
        });
      }
    );
  }
  await withClickBehaviorEnv(
    {
      CLICK_BEHAVIOR_MAX_CLICKS: "2",
      CLICK_BEHAVIOR_WINDOW_MS: "1000",
      CLICK_BEHAVIOR_MAP_CAP: "100",
    },
    () => {
      assert.deepEqual(collect.clickBehaviorConfig(), {
        mode: "enforce",
        maxClicks: 2,
        windowMs: 1000,
        mapCap: 100,
      });
    }
  );
});

test("evaluateClickBehaviorWindow：阈值、60000ms 边界、过期恢复与 entries 限长", () => {
  const t0 = 1_700_000_000_000;
  const input = { key: "203.0.113.9", windowMs: 60_000, maxClicks: 3 };

  let state = collect.evaluateClickBehaviorWindow(undefined, { ...input, nowMs: t0 });
  assert.equal(state.burst, false);
  state = collect.evaluateClickBehaviorWindow(state.next, { ...input, nowMs: t0 + 1000 });
  assert.equal(state.burst, false);
  // 窗口内已有 2 次点击，第 3 次仍未达阈值
  state = collect.evaluateClickBehaviorWindow(state.next, { ...input, nowMs: t0 + 2000 });
  assert.equal(state.burst, false);
  // 窗口内已有 3 次点击，再点即判异常
  state = collect.evaluateClickBehaviorWindow(state.next, { ...input, nowMs: t0 + 3000 });
  assert.equal(state.burst, true);
  assert.ok(state.next.entries.length <= input.maxClicks * 4);

  // 59_999ms 仍在窗口内；60_000ms 全部过期，计数归零恢复
  const boundary = { entries: [{ at: t0 }, { at: t0 }] };
  assert.equal(
    collect.evaluateClickBehaviorWindow(boundary, {
      key: "k",
      nowMs: t0 + 59_999,
      windowMs: 60_000,
      maxClicks: 2,
    }).burst,
    true,
    "59_999ms 未过期，应判异常"
  );
  const recovered = collect.evaluateClickBehaviorWindow(boundary, {
    key: "k",
    nowMs: t0 + 60_000,
    windowMs: 60_000,
    maxClicks: 2,
  });
  assert.equal(recovered.burst, false, "60_000ms 已过期，应放行");
  assert.equal(recovered.next.entries.length, 1, "过期项应被清除，只留当前点击");

  // 连续点击的 entries 受 maxClicks*4 上界约束
  let capped = collect.evaluateClickBehaviorWindow(undefined, { ...input, nowMs: t0 });
  for (let i = 1; i <= 40; i += 1) {
    capped = collect.evaluateClickBehaviorWindow(capped.next, { ...input, nowMs: t0 + i * 100 });
  }
  assert.ok(capped.next.entries.length <= input.maxClicks * 4);
});

test("checkClickBehaviorBurst：off/observe/enforce 与 mapCap 清理保留当前 key", async () => {
  const t0 = 1_700_000_000_000;
  const env = { CLICK_BEHAVIOR_MAX_CLICKS: "3", CLICK_BEHAVIOR_WINDOW_MS: "60_000" };

  await withClickBehaviorEnv({ ...env, CLICK_BEHAVIOR_MODE: "off" }, () => {
    for (let i = 0; i < 4; i += 1) {
      assert.equal(collect.checkClickBehaviorBurst("k-off", t0 + i).burst, false);
    }
    assert.equal(g.__zhxbClickBehavior, undefined, "off 模式不得创建状态");
  });

  await withClickBehaviorEnv({ ...env, CLICK_BEHAVIOR_MODE: "observe" }, () => {
    for (let i = 0; i < 4; i += 1) {
      assert.equal(collect.checkClickBehaviorBurst("k-observe", t0 + i).burst, false);
    }
    const map = g.__zhxbClickBehavior as Map<string, { entries: Array<{ at: number }> }>;
    assert.equal(map.get("k-observe")?.entries.length, 4, "observe 仍须更新状态");
  });

  await withClickBehaviorEnv({ ...env, CLICK_BEHAVIOR_MODE: "enforce" }, () => {
    assert.equal(collect.checkClickBehaviorBurst("k-a", t0).burst, false);
    assert.equal(collect.checkClickBehaviorBurst("k-a", t0 + 1).burst, false);
    assert.equal(collect.checkClickBehaviorBurst("k-a", t0 + 2).burst, false);
    assert.equal(collect.checkClickBehaviorBurst("k-a", t0 + 3).burst, true);
    assert.equal(collect.checkClickBehaviorBurst("k-b", t0).burst, false, "不同 key 互不串味");
    // 只存派生键与时间戳，不落原始 IP/UA
    assert.deepEqual([...(g.__zhxbClickBehavior as Map<string, unknown>).keys()], ["k-a", "k-b"]);
  });

  await withClickBehaviorEnv(
    {
      ...env,
      CLICK_BEHAVIOR_MODE: "enforce",
      CLICK_BEHAVIOR_MAP_CAP: "100",
      CLICK_BEHAVIOR_MAX_CLICKS: "2",
    },
    () => {
      assert.equal(collect.checkClickBehaviorBurst("k-current", t0).burst, false);
      for (let i = 0; i < 99; i += 1) {
        assert.equal(collect.checkClickBehaviorBurst(`k-old-${i}`, t0).burst, false);
      }
      const map = g.__zhxbClickBehavior as Map<string, unknown>;
      assert.equal(map.size, 100);
      assert.equal(map.has("k-current"), true);
      assert.equal(collect.checkClickBehaviorBurst("k-current", t0 + 60_000).burst, false);
      assert.equal(map.size, 1, "过期桶应被清理");
      assert.equal(map.has("k-current"), true, "当前 key 必须保留");
    }
  );
});

test("classifyClickHuman：probe → crawler → burst 顺序，未知 UA 默认真人，空 key 不进窗口", async () => {
  await withClickBehaviorEnv(
    { CLICK_BEHAVIOR_MODE: "enforce", CLICK_BEHAVIOR_MAX_CLICKS: "2" },
    () => {
      assert.deepEqual(collect.classifyClickHuman({ ua: "curl/7.88.1", key: "k" }), {
        human: false,
        reason: "probe",
      });
      assert.deepEqual(collect.classifyClickHuman({ ua: "Googlebot/2.1", key: "k" }), {
        human: false,
        reason: "crawler",
      });
      // 空 key 不触发窗口分配，更不会把所有匿名请求合并成一桶
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(collect.classifyClickHuman({ ua: "test-agent", key: "" }), {
          human: true,
          reason: "",
        });
      }
      assert.equal(g.__zhxbClickBehavior, undefined, "空 key 不触发窗口分配");
      assert.deepEqual(collect.classifyClickHuman({ ua: "test-agent", key: "k" }), {
        human: true,
        reason: "",
      });
      assert.deepEqual(collect.classifyClickHuman({ ua: "test-agent", key: "k" }), {
        human: true,
        reason: "",
      });
      assert.deepEqual(collect.classifyClickHuman({ ua: "test-agent", key: "k" }), {
        human: false,
        reason: "burst",
      });
      assert.deepEqual(
        [...(g.__zhxbClickBehavior as unknown as Map<string, unknown>).keys()],
        ["k"]
      );
    }
  );
});

test("trackClick：探针/爬虫 UA 不写 clean 列，写 crawler 旁路事件与旧列", async () => {
  const cases = [
    {
      ua: "curl/7.88.1",
      ip: "203.0.113.21",
      reason: "probe",
      source: "Bot-Click",
    },
    {
      ua: "Googlebot/2.1 (+http://www.google.com/bot.html)",
      ip: "203.0.113.22",
      reason: "crawler",
      source: "Google",
    },
    {
      ua: "test-agent",
      ip: "203.0.113.23",
      reason: "",
      source: "",
    },
    {
      ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
      ip: "203.0.113.24",
      reason: "",
      source: "",
    },
  ];

  for (const item of cases) {
    await withClickBehaviorEnv({}, async () => {
      const { linkId, postId } = await freshMonetizedFixture();
      await queries.trackClick(linkId, postId, {
        path: `/go/${linkId}`,
        channelSlug: "human-click-deals",
        ip: item.ip,
        ua: item.ua,
      });

      const human = item.reason === "";
      const counters = await clickCounters(linkId, postId);
      assert.equal(counters?.clicks, 1);
      assert.equal(counters?.pv, 1);
      assert.equal(counters?.clicksClean, human ? 1 : 0, `${item.ua} clicks_clean`);
      assert.equal(counters?.pvClean, human ? 1 : 0, `${item.ua} pv_clean`);

      const detail = await db.one<{ c: number; clean: number }>(
        "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
      );
      assert.equal(Number(detail?.c), 1);
      assert.equal(Number(detail?.clean), human ? 1 : 0, `${item.ua} link_clicks.is_clean`);

      const event = await db.one<{
        kind: string;
        source_type: string;
        source: string;
        visitor_key: string;
        device: string;
        device_model: string;
        device_os: string;
        device_browser: string;
        region: string;
        ip_label: string;
        ip_full: string;
      }>(
        `SELECT kind, source_type, source, visitor_key, device, device_model, device_os,
                device_browser, region, ip_label, ip_full FROM stat_events LIMIT 1`
      );
      assert.equal(event?.kind, human ? "click" : "crawler", `${item.ua} kind`);
      assert.equal(event?.ip_label, "203.0.113.*", "region/ipLabel 均保留");
      assert.equal(event?.ip_full, item.ip, "完整 IP 仅作 recordStat 第二参数");
      assert.ok(event?.region, "region 不得丢失");
      if (human) {
        assert.equal(event?.source_type, "direct");
        assert.ok(event?.visitor_key, "真人 click 保留派生 visitor_key");
      } else {
        assert.equal(event?.source_type, "crawler");
        assert.equal(event?.source, item.source, `${item.ua} 旁路来源`);
        assert.equal(event?.visitor_key, "");
        assert.equal(event?.device, "");
        assert.equal(event?.device_model, "");
        assert.equal(event?.device_os, "");
        assert.equal(event?.device_browser, "");
      }
    });
  }
});

test("trackClick：伪装浏览器的高频点击命中行为窗口，记 Bot-Burst 且不写 clean", async () => {
  await withClickBehaviorEnv(
    { CLICK_BEHAVIOR_MODE: "enforce", CLICK_BEHAVIOR_MAX_CLICKS: "3" },
    async () => {
      const { linkId, postId } = await freshMonetizedFixture();
      const meta = {
        path: `/go/${linkId}`,
        channelSlug: "human-click-deals",
        ip: "203.0.113.30",
        ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
      };
      for (let i = 0; i < 4; i += 1) {
        await queries.trackClick(linkId, postId, meta);
      }

      const counters = await clickCounters(linkId, postId);
      assert.equal(counters?.clicks, 4);
      assert.equal(counters?.pv, 4);
      assert.equal(counters?.clicksClean, 3, "第 4 次命中行为窗口不得写 clean");
      assert.equal(counters?.pvClean, 3);

      const detail = await db.one<{ c: number; clean: number }>(
        "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
      );
      assert.equal(Number(detail?.c), 4);
      assert.equal(Number(detail?.clean), 3);

      const events = await db.all<{
        kind: string;
        source: string;
        ip_label: string;
        ip_full: string;
      }>("SELECT kind, source, ip_label, ip_full FROM stat_events ORDER BY id ASC");
      assert.equal(events.filter((e) => e.kind === "click").length, 3);
      const bursts = events.filter((e) => e.kind === "crawler");
      assert.equal(bursts.length, 1);
      assert.equal(bursts[0].source, "Bot-Burst");
      assert.equal(bursts[0].ip_label, "203.0.113.*");
      assert.equal(bursts[0].ip_full, meta.ip);
    }
  );
});

test("closeStore() 清理 __zhxbClickBehavior 跨请求状态", async () => {
  g.__zhxbClickBehavior = new Map([["k", { entries: [{ at: 1 }] }]]);
  await db.closeStore();
  assert.equal(g.__zhxbClickBehavior, undefined);
});

test("后台展示文案：真人点击卡、屏蔽异常点击卡与登录时段口径说明", () => {
  const page = fs.readFileSync(
    new URL("../src/app/admin/(protected)/analytics/page.tsx", import.meta.url),
    "utf8"
  );
  assert.ok(page.includes("今日真人转链点击（已排除爬虫/异常）"));
  assert.ok(page.includes("近 7 天屏蔽异常点击（含已知爬虫旁路）"));
  assert.ok(page.includes('b.name === "Bot-Click" || b.name === "Bot-Burst"'));
  assert.ok(page.includes("仅统计站点登录/注册成功（含 OAuth），不含后台登录"));
});

test("OAuth 回调成功后写 login 事件进登录时段分布（不记邮箱/user id）", async () => {
  await freshDb();
  const loaderSource = `
    import { pathToFileURL } from "node:url";
    import path from "node:path";
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "next/server") return nextResolve("next/server.js", context);
      if (specifier === "next/headers") {
        const source = 'export const cookies = async () => ({ get: () => ({ value: "STATE" }), delete: () => {} });';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), format: 'module', shortCircuit: true };
      }
      if (specifier.startsWith("@/lib/")) {
        const name = specifier.slice(6);
        if (name === "queries" || name === "stat") {
          return nextResolve(pathToFileURL(path.join(process.cwd(), "src/lib", name + ".ts")).href, context);
        }
        const stubs = {
          "oauth-config": 'export const isOAuthProvider = () => true; export const resolveOAuthConfig = () => ({ tokenUrl: "https://oauth.test/token", tokenMethod: "GET", identityUrl: "https://oauth.test/me", userInfoUrl: "https://oauth.test/info", redirectUri: "https://xianbaoju.com/api/auth/qq/callback", clientId: "id", clientSecret: "secret", scope: "" });',
          "oauth-state": 'export const decodeOAuthState = () => ({ provider: "qq", next: "/", expiresAt: Date.now() + 60000, nonce: "n" }); export const oauthStateSecret = () => "s"; export const OAUTH_STATE_COOKIE = "zh_oauth_state"; export const OAUTH_STATE_COOKIE_PATH = "/";',
          "oauth-identity": 'export const normalizeOAuthUid = (u) => u; export const oauthDisplayName = () => "QQ 用户"; export const oauthNameCandidate = () => null; export const oauthNameTagged = () => false; export const oauthSyntheticEmail = (p, uid) => "oauth-" + p + "-" + uid + "@oauth.local";',
          "oauth-profile": 'export const displayNameFromProfile = () => ""; export const parseFormToken = () => "TOKEN"; export const parseJsonpObject = () => ({ openid: "OID123" }); export const parseJsonToken = () => null; export const profileErrorCode = () => "";',
          ratelimit: 'export const rateLimit = () => ({ ok: true });',
          req: 'export const clientIp = async () => "203.0.113.77";',
          "user-auth": 'export const setUserCookie = async () => {};',
        };
        const source = stubs[name] ?? "export {};";
        return { url: "data:text/javascript," + encodeURIComponent(source), format: "module", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

  const routeUrl = pathToFileURL(
    path.join(process.cwd(), "src/app/api/auth/[provider]/callback/route.ts")
  ).href;
  const { GET } = (await import(routeUrl)) as {
    GET: (req: unknown, ctx: { params: Promise<{ provider: string }> }) => Promise<Response>;
  };

  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/token")) return new Response("access_token=TOKEN&expires_in=3600");
    if (url.includes("/me")) return new Response('callback( {"openid":"OID123"} );');
    return new Response("{}");
  }) as typeof fetch;
  try {
    const req = {
      nextUrl: new URL("https://xianbaoju.com/api/auth/qq/callback?state=STATE&code=CODE"),
      headers: new Headers({
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
        "sec-ch-ua-model": '"Surface Laptop"',
        "sec-ch-ua-platform": '"Windows"',
        "sec-ch-ua-platform-version": '"15.0.0"',
      }),
    };
    const res = await GET(req, { params: Promise.resolve({ provider: "qq" }) });
    assert.equal(res.status, 307, "OAuth 成功仍应跳转");

    // recordLoginStat 是 fire-and-forget，轮询短窗口等事件落库
    let row:
      | {
          kind: string;
          path: string;
          ip_label: string;
          ip_full: string;
          device_model: string;
          device_os: string;
        }
      | undefined;
    for (let i = 0; i < 20; i += 1) {
      row = await db.one(
        `SELECT kind, path, ip_label, ip_full, device_model, device_os
           FROM stat_events WHERE kind = 'login' ORDER BY id DESC LIMIT 1`
      );
      if (row) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(row, "OAuth 回调成功应写 login 事件");
    assert.equal(row.path, stat.VISITOR_LOGIN_PATH);
    assert.equal(row.ip_label, "203.0.113.*");
    assert.equal(row.ip_full, "203.0.113.77");
    assert.equal(row.device_model, "Surface Laptop");
    assert.equal(row.device_os, "Windows 11");
    const allEvents = await db.all<Record<string, unknown>>("SELECT * FROM stat_events");
    assert.equal(allEvents.length, 1, "不得写入邮箱/user id 或其他事件");
    assert.ok(!JSON.stringify(allEvents).includes("oauth-qq-OID123"));
    assert.equal(
      (await stat.statLoginHours(7)).reduce((sum, hour) => sum + hour.count, 0),
      1,
      "OAuth 登录事件应计入登录时段分布"
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("后台两处真人 UV 卡片附降噪口径说明（与既有锁定标签共存）", () => {
  const admin = fs.readFileSync(
    new URL("../src/app/admin/(protected)/page.tsx", import.meta.url),
    "utf8"
  );
  const analytics = fs.readFileSync(
    new URL("../src/app/admin/(protected)/analytics/page.tsx", import.meta.url),
    "utf8"
  );
  const note = "低密度轮换代理仍可能残留，非安全边界";
  for (const [name, source] of [
    ["后台首页", admin],
    ["统计分析页", analytics],
  ] as const) {
    assert.ok(source.includes("今日真人 UV（已排除爬虫/异常）"), `${name} 既有卡片标题不得改动`);
    assert.ok(source.includes(note), `${name} 需附真人 UV 降噪口径注记`);
  }
  assert.ok(analytics.includes("PV_HUMAN_UV_MODE=observe"), "统计分析页需给出旧口径回退说明");
});
