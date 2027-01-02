/**
 * bot-shield 行为层回归：
 * - 豁免顺序（放行组 UA token / local / ADMIN_ALLOWED_IPS）先于一切拦截；
 * - forged_browser 指纹只命中「Chromium 结构特征 + 缺 sec-fetch-mode」，
 *   真人 Safari / Firefox / 真实 Chromium（带 sec-fetch-mode）不误伤；
 * - doc_rate 高频窗口、封禁与三态模式（off / observe / enforce）；
 * - proxy.ts 接线契约（参照 proxy-channel-404.test.ts 的源码断言模式）。
 * 纯逻辑模块：不碰 data/zhxb.db、不联网；nowMs 全部注入，不 sleep。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  botShieldConfig,
  checkDocRate,
  evaluateBotShield,
  isBotShieldExempt,
  looksLikeForgedBrowser,
  resetBotShieldForTests,
  type BotShieldInput,
} from "../src/lib/bot-shield.ts";

const BOT_SHIELD_ENV_KEYS = [
  "BOT_SHIELD_MODE",
  "BOT_SHIELD_DOC_LIMIT",
  "BOT_SHIELD_DOC_WINDOW_MS",
  "BOT_SHIELD_BAN_MS",
  "BOT_SHIELD_MAP_CAP",
  "ADMIN_ALLOWED_IPS",
] as const;

/** 每个用例独立环境 + 清空进程内状态，防同进程其他用例与外部环境串味 */
async function withBotShieldEnv<T>(
  values: Partial<Record<(typeof BOT_SHIELD_ENV_KEYS)[number], string | undefined>>,
  fn: () => T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of BOT_SHIELD_ENV_KEYS) saved[key] = process.env[key];
  try {
    resetBotShieldForTests();
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetBotShieldForTests();
  }
}

const T0 = 1_700_000_000_000;

/** 真实 Windows Chrome（带 like Gecko 与 sec-fetch-mode） */
const REAL_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
/** 伪装浏览器：Chromium 结构特征齐全但缺 sec-fetch-mode（生产 nginx 实证的 Linux 农场形态） */
const FORGED_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36";
const SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function shield(
  input: Partial<BotShieldInput> & { ip: string }
): ReturnType<typeof evaluateBotShield> {
  return evaluateBotShield({
    method: "GET",
    pathname: "/",
    ua: REAL_CHROME_UA,
    // 真实 Chromium 必带 sec-fetch-mode：默认给 navigate，缺省头场景由用例显式传
    headers: new Headers({ "user-agent": REAL_CHROME_UA, "sec-fetch-mode": "navigate" }),
    nowMs: T0,
    ...input,
  } as BotShieldInput);
}

test("botShieldConfig：默认 enforce/60/60s/600s/10000，非法值回退且不低于下限", async () => {
  await withBotShieldEnv(
    {
      BOT_SHIELD_MODE: undefined,
      BOT_SHIELD_DOC_LIMIT: undefined,
      BOT_SHIELD_DOC_WINDOW_MS: undefined,
      BOT_SHIELD_BAN_MS: undefined,
      BOT_SHIELD_MAP_CAP: undefined,
    },
    () => {
      assert.deepEqual(botShieldConfig(), {
        mode: "enforce",
        docLimit: 60,
        docWindowMs: 60_000,
        banMs: 600_000,
        mapCap: 10_000,
      });
    }
  );
  await withBotShieldEnv(
    {
      BOT_SHIELD_MODE: "observe",
      BOT_SHIELD_DOC_LIMIT: "5",
      BOT_SHIELD_DOC_WINDOW_MS: "2000",
      BOT_SHIELD_BAN_MS: "5000",
      BOT_SHIELD_MAP_CAP: "100",
    },
    () => {
      assert.deepEqual(botShieldConfig(), {
        mode: "observe",
        docLimit: 5,
        docWindowMs: 2000,
        banMs: 5000,
        mapCap: 100,
      });
    }
  );
  for (const bad of ["", "abc", "1.5", "1", "-3", "9007199254740992"]) {
    await withBotShieldEnv(
      {
        BOT_SHIELD_MODE: "invalid-mode",
        BOT_SHIELD_DOC_LIMIT: bad,
        BOT_SHIELD_DOC_WINDOW_MS: bad,
        BOT_SHIELD_BAN_MS: bad,
        BOT_SHIELD_MAP_CAP: bad,
      },
      () => {
        assert.deepEqual(botShieldConfig(), {
          mode: "enforce",
          docLimit: 60,
          docWindowMs: 60_000,
          banMs: 600_000,
          mapCap: 10_000,
        });
      }
    );
  }
});

test("isBotShieldExempt：放行组 token 命中豁免，token 边界防伪造串白拿", async () => {
  await withBotShieldEnv({ ADMIN_ALLOWED_IPS: undefined }, () => {
    for (const ua of [
      "OAI-SearchBot/1.0",
      "Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)",
      "ChatGPT-User/1.0",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; Bingbot/2.0)",
      "PerplexityBot/1.0",
    ]) {
      assert.equal(isBotShieldExempt(ua, "203.0.113.8"), true, ua);
    }
    // token 边界：伪造串含放行 token 子串不豁免
    assert.equal(isBotShieldExempt("NotGooglebot/1.0", "203.0.113.8"), false);
    assert.equal(isBotShieldExempt("MyChatGPT-UserX/1.0", "203.0.113.8"), false);
    assert.equal(isBotShieldExempt(null, "203.0.113.8"), false);
    assert.equal(isBotShieldExempt("", "203.0.113.8"), false);
  });
});

test("isBotShieldExempt：local 与 ADMIN_ALLOWED_IPS 来源豁免，且 UA 豁免先于 IP", async () => {
  await withBotShieldEnv({ ADMIN_ALLOWED_IPS: "198.51.100.23" }, () => {
    assert.equal(isBotShieldExempt(null, "local"), true);
    assert.equal(isBotShieldExempt("curl/8.5.0", "local"), true);
    assert.equal(isBotShieldExempt(null, "198.51.100.23"), true);
    assert.equal(isBotShieldExempt(null, "198.51.100.24"), false);
    assert.equal(isBotShieldExempt(null, "10.12.34.56"), true, "内网地址恒豁免");
    // UA 与 IP 任一命中即豁免
    assert.equal(isBotShieldExempt("OAI-SearchBot/1.0", "203.0.113.8"), true);
  });
});

test("looksLikeForgedBrowser：Chromium 结构特征 + 缺 sec-fetch-mode 才命中", async () => {
  assert.equal(
    looksLikeForgedBrowser(new Headers({ "user-agent": FORGED_UA })),
    true,
    "Chromium UA 缺 sec-fetch-mode"
  );
  assert.equal(
    looksLikeForgedBrowser(new Headers({ "user-agent": FORGED_UA, "sec-fetch-mode": "navigate" })),
    false,
    "真实 Chromium 必带 sec-fetch-mode"
  );
  assert.equal(
    looksLikeForgedBrowser(new Headers({ "user-agent": SAFARI_UA })),
    false,
    "Safari 无 Chrome/ token，永不命中"
  );
  assert.equal(
    looksLikeForgedBrowser(
      new Headers({ "user-agent": "Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/128.0" })
    ),
    false,
    "Firefox 不命中"
  );
  assert.equal(looksLikeForgedBrowser(new Headers()), false, "空 UA 不命中");
});

test("豁免：放行组 UA / local / ADMIN_ALLOWED_IPS 在伪装指纹之前放行", async () => {
  await withBotShieldEnv({ ADMIN_ALLOWED_IPS: "198.51.100.23" }, () => {
    // 放行组 UA 即使伪装指纹齐全也豁免（residual 与 nginx 口径一致）
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: "OAI-SearchBot/1.0",
        headers: new Headers({ "user-agent": "OAI-SearchBot/1.0" }),
      }),
      { action: "allow" }
    );
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: "Googlebot/2.1",
        headers: new Headers({ "user-agent": "Googlebot/2.1" }),
      }),
      { action: "allow" }
    );
    // local 豁免
    assert.deepEqual(shield({ ip: "local" }), { action: "allow" });
    // ADMIN_ALLOWED_IPS 豁免
    assert.deepEqual(shield({ ip: "198.51.100.23" }), { action: "allow" });
  });
});

test("exempt allowlist token wins over forged chrome ua", async () => {
  await withBotShieldEnv({}, () => {
    // 交叉用例：UA 同时满足伪装指纹（Chrome/<数字> + like Gecko 且缺 sec-fetch-mode）
    // 与放行组 token（OAI-SearchBot），ip 为非豁免来源——豁免判定必须先于拦截判定。
    const ua = `${FORGED_UA} OAI-SearchBot/1.0`;
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua,
        headers: new Headers({ "user-agent": ua }),
      }),
      { action: "allow" }
    );
  });
});

test("forged_browser：Chrome UA 缺 sec-fetch-mode 拦截，GET/HEAD 适用，POST 不适用", async () => {
  await withBotShieldEnv({}, () => {
    const headers = new Headers({ "user-agent": FORGED_UA });
    const blocked = shield({ ip: "203.0.113.8", ua: FORGED_UA, headers });
    assert.deepEqual(blocked, { action: "block", reason: "forged_browser", retryAfter: 60 });
    // HEAD 同样适用
    assert.equal(
      shield({ ip: "203.0.113.8", ua: FORGED_UA, headers, method: "HEAD" }).action,
      "block"
    );
    // POST 等非 GET/HEAD 不做行为判定
    assert.deepEqual(shield({ ip: "203.0.113.9", ua: FORGED_UA, headers, method: "POST" }), {
      action: "allow",
    });
  });
});

test("真人浏览器不误伤：真实 Chromium / Safari / Firefox / curl 恒放行", async () => {
  await withBotShieldEnv({}, () => {
    assert.deepEqual(
      shield({ ip: "203.0.113.8" }),
      { action: "allow" },
      "真实 Chrome 带 sec-fetch-mode"
    );
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: SAFARI_UA,
        headers: new Headers({ "user-agent": SAFARI_UA }),
      }),
      { action: "allow" },
      "Safari 缺 sec-fetch-mode 也不命中"
    );
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: "Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/128.0",
        headers: new Headers({
          "user-agent": "Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/128.0",
        }),
      }),
      { action: "allow" },
      "Firefox 不命中"
    );
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: "curl/8.5.0",
        headers: new Headers({ "user-agent": "curl/8.5.0" }),
      }),
      { action: "allow" },
      "非浏览器 UA 不由本层拦（robots + nginx 层管）"
    );
  });
});

test("doc_rate：60s 窗内第 61 次页面请求 block，封禁期间合法 UA 也 block", async () => {
  await withBotShieldEnv({}, () => {
    // 前 60 次全部放行（阈值 60，第 61 次才拦）
    for (let i = 1; i <= 60; i += 1) {
      const r = shield({ ip: "203.0.113.77", pathname: `/p/${i}`, nowMs: T0 + i * 100 });
      assert.deepEqual(r, { action: "allow" }, `第 ${i} 次应放行`);
    }
    const sixtyOne = shield({ ip: "203.0.113.77", pathname: "/p/61", nowMs: T0 + 61 * 100 });
    assert.deepEqual(sixtyOne, { action: "block", reason: "doc_rate", retryAfter: 600 });

    // 封禁生效：即便 UA 合法（带 sec-fetch-mode）也 block，Retry-After 为封禁剩余秒数
    const during = shield({ ip: "203.0.113.77", pathname: "/p/62", nowMs: T0 + 62 * 100 });
    assert.deepEqual(during, { action: "block", reason: "doc_rate", retryAfter: 600 });
    // 非 GET/HEAD 请求在封禁期内不受影响（行为判定只适用 GET/HEAD）
    assert.deepEqual(
      shield({ ip: "203.0.113.77", pathname: "/api/health", method: "POST", nowMs: T0 + 63 * 100 }),
      { action: "allow" }
    );
  });
});

test("doc_rate：59_999ms 窗内仍触发，60_000ms 全部过期后放行", async () => {
  await withBotShieldEnv({ BOT_SHIELD_DOC_LIMIT: "3" }, () => {
    for (let i = 1; i <= 3; i += 1) {
      assert.equal(
        shield({ ip: "203.0.113.5", pathname: `/p/${i}`, nowMs: T0 }).action,
        "allow",
        `第 ${i} 次应放行`
      );
    }
    assert.equal(
      shield({ ip: "203.0.113.5", pathname: "/p/4", nowMs: T0 + 59_999 }).action,
      "block",
      "59_999ms 未过期，第 4 次应拦截"
    );
  });
  await withBotShieldEnv({ BOT_SHIELD_DOC_LIMIT: "3" }, () => {
    for (let i = 1; i <= 3; i += 1) {
      shield({ ip: "203.0.113.6", pathname: `/p/${i}`, nowMs: T0 });
    }
    assert.equal(
      shield({ ip: "203.0.113.6", pathname: "/p/4", nowMs: T0 + 60_000 }).action,
      "allow",
      "60_000ms 已过期，应放行"
    );
  });
});

test("doc_rate：?_rsc 预取不计入窗口，RSC 头信号同样不计", async () => {
  await withBotShieldEnv({ BOT_SHIELD_DOC_LIMIT: "3" }, () => {
    for (let i = 1; i <= 20; i += 1) {
      assert.deepEqual(
        shield({
          ip: "203.0.113.10",
          pathname: `/p/${i}`,
          nowMs: T0 + i,
          searchParams: new URLSearchParams(`_rsc=abc${i}`),
        }),
        { action: "allow" },
        `_rsc 请求第 ${i} 次不应计数`
      );
    }
    // RSC 头信号（rsc: 1）由 checkDocRate 的 isRscOrPrefetchRequest 判定
    for (let i = 1; i <= 20; i += 1) {
      assert.equal(
        checkDocRate("203.0.113.11", `/p/${i}`, new Headers({ rsc: "1" }), T0 + i).block,
        false,
        "rsc 头信号不应计数"
      );
    }
    // 同 IP 真实页面请求仍未被 _rsc 洪水误伤
    assert.deepEqual(shield({ ip: "203.0.113.10", pathname: "/p/21", nowMs: T0 + 100 }), {
      action: "allow",
    });
  });
});

test("doc_rate：/api/* 与非页面路由不计入窗口", async () => {
  await withBotShieldEnv({ BOT_SHIELD_DOC_LIMIT: "3" }, () => {
    for (const pathname of [
      "/api/health",
      "/api",
      "/not-a-real-page",
      "/.env",
      "/wp-admin/x.php",
    ]) {
      for (let i = 1; i <= 10; i += 1) {
        assert.equal(
          shield({ ip: "203.0.113.12", pathname, nowMs: T0 + i }).action,
          "allow",
          `${pathname} 第 ${i} 次不应计数`
        );
      }
    }
    // 白名单路径才开始计数
    assert.deepEqual(shield({ ip: "203.0.113.12", pathname: "/", nowMs: T0 + 100 }), {
      action: "allow",
    });
  });
});

test("observe：命中判定只返回 observe 不拦截，状态照常更新", async () => {
  await withBotShieldEnv({ BOT_SHIELD_MODE: "observe" }, () => {
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: FORGED_UA,
        headers: new Headers({ "user-agent": FORGED_UA }),
      }),
      { action: "observe", reason: "forged_browser" }
    );
    for (let i = 1; i <= 61; i += 1) {
      const r = shield({ ip: "203.0.113.13", pathname: `/p/${i}`, nowMs: T0 + i });
      assert.notEqual(r.action, "block", `observe 第 ${i} 次不得 block`);
    }
    assert.deepEqual(shield({ ip: "203.0.113.13", pathname: "/p/62", nowMs: T0 + 62 }), {
      action: "observe",
      reason: "doc_rate",
      retryAfter: 600,
    });
  });
});

test("off：恒 allow 且不创建进程内状态", async () => {
  await withBotShieldEnv({ BOT_SHIELD_MODE: "off" }, () => {
    assert.deepEqual(
      shield({
        ip: "203.0.113.8",
        ua: FORGED_UA,
        headers: new Headers({ "user-agent": FORGED_UA }),
      }),
      { action: "allow" }
    );
    for (let i = 1; i <= 70; i += 1) {
      assert.deepEqual(shield({ ip: "203.0.113.14", pathname: `/p/${i}`, nowMs: T0 + i }), {
        action: "allow",
      });
    }
    const g = globalThis as unknown as Record<string, unknown>;
    assert.equal(g.__zhxbBotShield, undefined, "off 模式不得创建状态");
  });
});

test("MapCap：LRU 淘汰不抛错，当前 key 保留", async () => {
  await withBotShieldEnv({ BOT_SHIELD_MAP_CAP: "100", BOT_SHIELD_DOC_LIMIT: "60" }, () => {
    const t0 = T0;
    for (let i = 0; i < 100; i += 1) {
      assert.equal(
        checkDocRate(`203.0.114.${i % 256}.${Math.floor(i / 256)}`, "/", null, t0).block,
        false
      );
    }
    const g = globalThis as unknown as {
      __zhxbBotShield?: { docHits: Map<string, unknown>; bans: Map<string, unknown> };
    };
    assert.equal(g.__zhxbBotShield?.docHits.size, 100);
    // 第 101 个 ip 触发 LRU 淘汰：不抛错、容量回到上限、当前 key 保留
    assert.doesNotThrow(() => checkDocRate("203.0.115.1", "/", null, t0 + 1));
    assert.ok((g.__zhxbBotShield?.docHits.size ?? 0) <= 100);
    assert.equal(g.__zhxbBotShield?.docHits.has("203.0.115.1"), true, "当前 key 必须保留");
    // bans Map 同样受 cap 约束
    for (let i = 0; i < 120; i += 1) {
      const bans = g.__zhxbBotShield?.bans;
      bans?.set(`203.0.116.${i % 256}.${Math.floor(i / 256)}`, t0 + 600_000);
      if (bans && bans.size > 150) bans.clear();
    }
    assert.doesNotThrow(() => checkDocRate("203.0.115.1", "/", null, t0 + 2));
  });
});

test("resetBotShieldForTests：清空后窗口与封禁不残留", async () => {
  await withBotShieldEnv({ BOT_SHIELD_DOC_LIMIT: "2" }, () => {
    for (let i = 1; i <= 3; i += 1) {
      shield({ ip: "203.0.113.15", pathname: `/p/${i}`, nowMs: T0 + i });
    }
    assert.equal(shield({ ip: "203.0.113.15", pathname: "/p/4", nowMs: T0 + 4 }).action, "block");
    resetBotShieldForTests();
    assert.equal(
      shield({ ip: "203.0.113.15", pathname: "/p/1", nowMs: T0 + 5 }).action,
      "allow",
      "清空状态后同 IP 重新计数"
    );
  });
});

test("proxy 接线契约：evaluateBotShield 可执行调用 + 两个 bot_shield 信号 + 放行组 import", async () => {
  const proxySource = fs.readFileSync(path.join(process.cwd(), "src", "proxy.ts"), "utf8");
  assert.match(
    proxySource,
    /import \{ evaluateBotShield \} from "\.\/lib\/bot-shield";/,
    "proxy 必须导入 evaluateBotShield"
  );
  assert.match(
    proxySource,
    /const shield = evaluateBotShield\(\{\s*method: req\.method,/,
    "必须是可执行调用语句"
  );
  assert.match(
    proxySource,
    /recordSecEvent\(\s*req,\s*pathname,\s*shield\.reason === "doc_rate" \? "bot_shield_rate" : "bot_shield_forged"\s*\)/,
    "block 分支必须区分两个 sec 信号"
  );
  assert.match(
    proxySource,
    /recordSecEvent\(req, pathname, "bot_shield_" \+ shield\.reason\)/,
    "observe 分支必须记 sec 事件"
  );
  assert.match(proxySource, /status: 403/, "block 必须返回 403");
  assert.match(proxySource, /"Retry-After": String\(shield\.retryAfter \?\? 60\)/);

  const shieldSource = fs.readFileSync(
    path.join(process.cwd(), "src", "lib", "bot-shield.ts"),
    "utf8"
  );
  assert.match(
    shieldSource,
    /import \{[^}]*AI_ALLOW_GROUPS[^}]*\} from "\.\/ai-crawler-policy\.ts";/,
    "bot-shield 必须从 ai-crawler-policy 导入放行组（可执行语句本体）"
  );
  assert.match(shieldSource, /GEO_SEARCH_CRAWLERS/, "传统搜索引擎组也必须纳入放行");
  assert.match(
    shieldSource,
    /import \{[^}]*isExcludedStatIp[^}]*\} from "\.\/stat-collect\.ts";/,
    "IP 豁免必须复用 stat-collect 的 isExcludedStatIp"
  );
});
