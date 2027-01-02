/**
 * 行为层 bot-shield（纯逻辑模块：不 import db / next/server，状态挂 globalThis）。
 *
 * 目标：自动识别并拦截「伪装成真浏览器的脚本抓取」与「高频机器访问页面」。
 * 两条判定：
 * 1. forged_browser（伪装浏览器指纹）：UA 同时含 `Chrome/<数字>` 与 `like Gecko`
 *    （2012 年后真实 Chromium 内核浏览器都带这两段），但请求缺 `sec-fetch-mode`
 *    头——Edge / 微信 / WebView 等 Chromium 系真浏览器必带该头，Safari / Firefox
 *    因不含 `Chrome/` token 不命中，真人不受影响。仅适用 GET / HEAD；
 * 2. doc_rate（页面高频）：GET/HEAD 命中真实页面路由（复用 stat-collect 的
 *    isKnownPageRoute 白名单，/api/*、静态资源、_rsc 预取天然不计）的请求，
 *    按 IP 记 60s 滑动窗，超阈值封禁一段时间（进程内存态）。
 *
 * 禁录边界（与 nginx / robots 口径对齐，禁止在这里扩大）：
 * - 不拦 curl / wget / python 等非浏览器 UA：由 robots.txt + nginx 层管理；
 * - 不按 IP 段 / 国家拦截：会误伤真实用户与搜索引擎出口；
 * - 真人 Safari / Firefox 不含 `Chrome/` token，永不命中伪装判定；
 * - NAT 共享出口阈值取宽（默认 60 次/60s），真人翻页速度远低于该阈值；
 * - 放行组豁免先于一切拦截：AI 搜索 / 用户代访 / 传统搜索引擎 UA 与
 *   本机 / ADMIN_ALLOWED_IPS 来源恒放行（伪造 UA 含放行 token 可白拿豁免，
 *   属接受 residual，与 nginx 精确 UA 口径一致）。
 *
 * 三态 BOT_SHIELD_MODE：off 恒放行；observe 命中只记事件不拦截；
 * 默认 enforce（非法值回退）。阈值类 env 非法值一律回退默认（safeIntEnv 同款）。
 * 状态（docHits / bans）只驻进程内存，重启清零；多实例部署前需换 PG / Redis。
 * 保持 `.ts` 显式相对导入风格，便于 strip-types 直接 import。
 */
import { AI_ALLOW_GROUPS, GEO_SEARCH_CRAWLERS } from "./ai-crawler-policy.ts";
import { isExcludedStatIp, isKnownPageRoute, isRscOrPrefetchRequest } from "./stat-collect.ts";

export type BotShieldMode = "off" | "observe" | "enforce";
export type BotShieldReason = "forged_browser" | "doc_rate";
export type BotShieldAction = "allow" | "block" | "observe";
export type BotShieldResult = {
  action: BotShieldAction;
  reason?: BotShieldReason;
  retryAfter?: number;
};
export type BotShieldHeaders = { get(name: string): string | null | undefined } | null | undefined;
export type BotShieldSearchParams = { has(name: string): boolean } | null | undefined;
export type BotShieldInput = {
  method: string;
  pathname: string;
  ua: string | null | undefined;
  headers: BotShieldHeaders;
  ip: string;
  /** 可注入（单测边界）；缺省用 Date.now() */
  nowMs?: number;
  /** 供 `?_rsc` 预取豁免；proxy 传 req.nextUrl.searchParams */
  searchParams?: BotShieldSearchParams;
};

/** 与 stat-collect 的 safeIntEnv 同构：非法 / 非安全整数 / 低于下限一律回退默认 */
function safeIntEnv(name: string, fallback: number, min: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw >= min ? raw : fallback;
}

export type BotShieldConfig = {
  mode: BotShieldMode;
  docLimit: number;
  docWindowMs: number;
  banMs: number;
  mapCap: number;
};

export function botShieldConfig(): BotShieldConfig {
  const rawMode = (process.env.BOT_SHIELD_MODE ?? "enforce").trim().toLowerCase();
  const mode: BotShieldMode = rawMode === "off" || rawMode === "observe" ? rawMode : "enforce";
  return {
    mode,
    docLimit: safeIntEnv("BOT_SHIELD_DOC_LIMIT", 60, 2),
    docWindowMs: safeIntEnv("BOT_SHIELD_DOC_WINDOW_MS", 60_000, 1000),
    banMs: safeIntEnv("BOT_SHIELD_BAN_MS", 600_000, 1000),
    mapCap: safeIntEnv("BOT_SHIELD_MAP_CAP", 10_000, 100),
  };
}

/** 放行组全集：AI 搜索 / 用户代访 / 良性 bot + 传统搜索引擎（与 nginx 口径一致） */
const ALLOW_TOKENS: readonly string[] = [...AI_ALLOW_GROUPS, ...GEO_SEARCH_CRAWLERS];

function escapeToken(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 放行 token 正则：精确包含 + token 边界（首尾不得紧邻字母数字），
 * 避免「NotGooglebot / MyChatGPT-UserX」这类伪造串白拿豁免。
 * 伪造 UA 主动带上真 token（如完整含 "Googlebot"）仍会豁免——接受该 residual，
 * 与 nginx 精确 UA 匹配的口径一致（伪造者拿到的是放行，不是加锁）。
 */
const ALLOW_TOKEN_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${ALLOW_TOKENS.map(escapeToken).join("|")})(?![A-Za-z0-9])`,
  "i"
);

/**
 * 豁免判定（先于一切拦截，顺序固定）：
 * a. UA 命中放行组 token（AI_ALLOW_GROUPS + GEO_SEARCH_CRAWLERS，带边界精确包含）；
 * b. ip === "local" 或命中 ADMIN_ALLOWED_IPS 白名单（复用 isExcludedStatIp）；
 * c. 任一命中即豁免。
 */
export function isBotShieldExempt(
  ua: string | null | undefined,
  ip: string,
  adminIps: string | null | undefined = process.env.ADMIN_ALLOWED_IPS
): boolean {
  if (ua && ALLOW_TOKEN_RE.test(ua.trim())) return true;
  if (ip === "local") return true;
  return isExcludedStatIp(ip, adminIps);
}

/**
 * 判定一：伪装浏览器指纹。UA 同时含 `Chrome/<数字>` 与 `like Gecko`
 * （Chromium 系结构特征）且缺 sec-fetch-mode 头 → 伪装。
 * Safari / Firefox 无 `Chrome/` token 不命中；真实 Chromium 浏览器必带
 * sec-fetch-mode。适用 method 由 evaluateBotShield 限定 GET / HEAD。
 */
export function looksLikeForgedBrowser(headers: BotShieldHeaders): boolean {
  const ua = (headers?.get("user-agent") ?? "").trim();
  if (!ua) return false;
  if (!/Chrome\/\d/.test(ua)) return false;
  if (!/like Gecko/i.test(ua)) return false;
  const secFetchMode = (headers?.get("sec-fetch-mode") ?? "").trim();
  return secFetchMode === "";
}

const BOT_SHIELD_GLOBAL_KEY = "__zhxbBotShield";
type BotShieldGlobalState = {
  docHits: Map<string, number[]>;
  bans: Map<string, number>;
};
type BotShieldGlobal = {
  __zhxbBotShield?: BotShieldGlobalState;
};

/** 仅供单测清空进程内状态；生产代码不得调用 */
export function resetBotShieldForTests(): void {
  delete (globalThis as unknown as BotShieldGlobal)[BOT_SHIELD_GLOBAL_KEY];
}

function shieldState(): BotShieldGlobalState {
  const g = globalThis as unknown as BotShieldGlobal;
  if (!g.__zhxbBotShield) g.__zhxbBotShield = { docHits: new Map(), bans: new Map() };
  return g.__zhxbBotShield;
}

/**
 * 容量上限 LRU 淘汰（与 stat-collect 的 PV_BEHAVIOR_MAP_CAP 同构）：
 * 先按窗口/封禁到期清过期桶，再按访问顺序淘汰最旧 key 且保留当前 key。
 */
function trimMaps(
  docHits: Map<string, number[]>,
  bans: Map<string, number>,
  currentKey: string,
  nowMs: number,
  windowMs: number
): void {
  const cap = botShieldConfig().mapCap;
  if (docHits.size > cap) {
    for (const [key, hits] of docHits) {
      if (docHits.size <= cap) break;
      if (key === currentKey) continue;
      const last = hits[hits.length - 1];
      if (last !== undefined && nowMs - last < windowMs) continue;
      docHits.delete(key);
    }
    for (const key of docHits.keys()) {
      if (docHits.size <= cap) break;
      if (key === currentKey) continue;
      docHits.delete(key);
    }
  }
  if (bans.size > cap) {
    for (const [key, until] of bans) {
      if (bans.size <= cap) break;
      if (key === currentKey) continue;
      if (until <= nowMs) bans.delete(key);
    }
    for (const key of bans.keys()) {
      if (bans.size <= cap) break;
      if (key === currentKey) continue;
      bans.delete(key);
    }
  }
}

export type DocRateResult = { block: boolean; counted: boolean; retryAfter: number };

/**
 * 判定二：页面高频滑动窗（参照 ratelimit.ts 的 hits 时间戳数组实现）。
 * 计数条件：ip 未被封禁、且请求不是 RSC 预取（头信号在这里判，?_rsc 查询参数
 * 由 evaluateBotShield 用注入的 searchParams 判）；路径白名单与 /api 排除同样
 * 在 evaluateBotShield 完成后才会进入本函数（防御式再判一次）。
 * 窗内计数（不含本次）已达阈值时本次照常计数并触发封禁（第 61 次即 block）。
 * nowMs 必须注入（禁止内部 Date.now()），便于不 sleep 测边界。
 */
export function checkDocRate(
  ip: string,
  pathname: string,
  headers: BotShieldHeaders,
  nowMs: number
): DocRateResult {
  const config = botShieldConfig();
  const state = shieldState();
  const { docHits, bans } = state;

  // 封禁期内直接 block，不计数、不延长封禁
  const bannedUntil = bans.get(ip);
  if (bannedUntil !== undefined) {
    if (nowMs < bannedUntil) {
      return {
        block: true,
        counted: false,
        retryAfter: Math.max(1, Math.ceil((bannedUntil - nowMs) / 1000)),
      };
    }
    bans.delete(ip);
  }

  if (!isKnownPageRoute(pathname) || pathname.startsWith("/api")) {
    return { block: false, counted: false, retryAfter: 0 };
  }
  // RSC 预取 / 软导航头信号不是页面访问：不计入窗口（?_rsc 参数由调用方判）
  if (isRscOrPrefetchRequest(null, headers)) {
    return { block: false, counted: false, retryAfter: 0 };
  }

  let hits = docHits.get(ip) ?? [];
  hits = hits.filter((at) => nowMs - at < config.docWindowMs);
  hits.push(nowMs);
  // Map.set 已存在的 key 不改变顺序，显式 delete+set 才算一次访问
  docHits.delete(ip);
  docHits.set(ip, hits);

  const block = hits.length > config.docLimit;
  if (block) {
    bans.set(ip, nowMs + config.banMs);
  }
  trimMaps(docHits, bans, ip, nowMs, config.docWindowMs);
  const until = bans.get(ip);
  return {
    block,
    counted: true,
    retryAfter: block && until !== undefined ? Math.max(1, Math.ceil((until - nowMs) / 1000)) : 0,
  };
}

/**
 * 主入口：豁免 → forged_browser → doc_rate，三态由 BOT_SHIELD_MODE 控制。
 * off → 恒 allow（且不创建状态）；observe → 命中只返回 observe（proxy 记
 * sec 事件不拦截）；enforce → 命中返回 block 并附 Retry-After（伪装给 60，
 * 高频给封禁剩余秒数）。
 */
export function evaluateBotShield(input: BotShieldInput): BotShieldResult {
  const config = botShieldConfig();
  if (config.mode === "off") return { action: "allow" };
  const nowMs = input.nowMs ?? Date.now();
  // evaluate 侧统一 UA 视图：ua 字段优先，headers.user-agent 兜底
  const headers: { get(name: string): string | null | undefined } = {
    get: (name: string) => {
      if (name.toLowerCase() === "user-agent") {
        return input.ua ?? input.headers?.get(name) ?? null;
      }
      return input.headers?.get(name) ?? null;
    },
  };
  if (isBotShieldExempt(headers.get("user-agent"), input.ip)) return { action: "allow" };

  const isDoc = input.method === "GET" || input.method === "HEAD";
  if (!isDoc) return { action: "allow" };

  const forged = looksLikeForgedBrowser(headers);
  if (forged) {
    if (config.mode === "observe") return { action: "observe", reason: "forged_browser" };
    return { action: "block", reason: "forged_browser", retryAfter: 60 };
  }

  // ?_rsc 查询参数是软导航载荷：不计入高频窗口
  if (input.searchParams?.has("_rsc")) return { action: "allow" };

  const doc = checkDocRate(input.ip, input.pathname, headers, nowMs);
  if (doc.block) {
    if (config.mode === "observe") {
      return { action: "observe", reason: "doc_rate", retryAfter: doc.retryAfter };
    }
    return { action: "block", reason: "doc_rate", retryAfter: doc.retryAfter };
  }
  return { action: "allow" };
}
