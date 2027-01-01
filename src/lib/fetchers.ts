import * as cheerio from "cheerio";
import type { Source } from "./types";
import { detectPlatform, extractPriceFromContent } from "./ai";
import { DEFAULT_DEAL_PATTERN } from "./deal-signal";
import { detailHtmlToText, detailSelectorFor, preferFullerTitle } from "./detail-html";
import { extractStorableImages, isStorableImage, resolveProxiedImage } from "./post-images";
import { buildPageUrls } from "./paging";
import {
  searchWeibo,
  searchWeiboAuthor,
  weiboHotSearch,
  weiboHotTimeline,
  weiboStamp,
} from "./weibo";
import { allowPrivateSourcesForIngest, assertPublicUrlDeep } from "./ssrf";
import { openapiItems } from "./fetchers-openapi";
import { readTextLimited } from "./read-text";
import { parseFeedItems } from "./feed-parse";
import { parseIxbkComments, type IxbkComment } from "./ixbk-comments";

export type RawItem = {
  title: string;
  url?: string;
  description?: string;
  platform?: string;
  price?: number | null;
  /** 来源站自己的栏目名，用于路由到不同频道 */
  category?: string;
  /** 来源站标记的发布者（微博博主 / 论坛楼主 / 聚合站作者），用于按作者路由 */
  author?: string;
  /** 配图（详情页首图），没有则空 */
  image?: string;
  /** 详情页图集：第 0 张同时写 posts.image，其余写 post_images */
  images?: string[];
  /** 来源站给出的原始发布时间（YYYY-MM-DD HH:mm:ss），没有就用抓取时间 */
  publishedAt?: string;
  /** 详情页里的上游评论（仅配置了 comments 的源），入库时写入 comments 表 */
  comments?: IxbkComment[];
  /**
   * 源站在列表里把该条目标为失效（dead class）。
   * 只对**已入库**帖回传，用于自动更新失效评分；新条目按 skipDead 语义不采。
   */
  dead?: boolean;
};

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36";

/** 标题标准化（去空白 + 小写）：与 ingest 侧 knownTitles 的建集合方式保持一致 */
function normalizeTitle(title: string): string {
  return title.replace(/\s+/g, "").toLowerCase();
}

/** 302/303/307 等重定向状态：fetch 用 redirect:"manual" 时需要逐跳复查 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 可重试的瞬态状态：限流与网关/上游临时错误；其它 4xx（401/403/404 等）一律不重试 */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Retry-After 等待上限：源站把秒数写成 86400 时不能把采集协程挂死 */
const MAX_RETRY_AFTER_MS = 2000;

export type FetchTextOptions = {
  /** 最多重试次数（不含首次），默认 2 → 最多 3 次尝试 */
  retries?: number;
  /** 线性退避基数：第 n 次重试等待 retryDelayMs * n（n 从 1 起），默认 300 */
  retryDelayMs?: number;
  /** 单测注入用，默认真实 setTimeout */
  sleep?: (ms: number) => Promise<void>;
};

class RetryableHttpError extends Error {
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null) {
    super(`HTTP ${status}`);
    this.name = "RetryableHttpError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** 解析 Retry-After（秒）：上限 2s，非数字/负数忽略（返回 null 走默认退避） */
function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * 只有 fetch 自身抛出的网络/超时错误才值得重试；
 * 本项目自己抛的 Error（重定向缺 Location/非法 URL/超 3 跳、DNS 复查失败、响应体超 2MB、4xx）不重试。
 */
function isTransientFetchError(err: unknown): boolean {
  if (err instanceof RetryableHttpError) return true;
  if (typeof DOMException !== "undefined" && err instanceof DOMException) return true;
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
    if (err instanceof TypeError) return true;
  }
  return false;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 单次尝试：redirect:"manual" 逐跳复查 + 同源 Cookie 规则，出错直接抛给 fetchText 判定是否重试 */
async function fetchOnce(
  url: string,
  fetchImpl: typeof fetch,
  extraHeaders?: Record<string, string>
): Promise<string> {
  const origin = hostOrigin(url);
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    // redirect:"manual" 关掉底层自动跳转：默认 follow 会对每一跳放行，
    // 「源站 302 跳内网/元数据地址」就成了 SSRF 绕过，必须逐跳复查
    const res = await fetchImpl(current, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        // Cookie 只发给入口同源：跨域跳转时继续带就等于把会话泄给第三方
        ...(extraHeaders && hostOrigin(current) === origin ? extraHeaders : undefined),
      },
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
      redirect: "manual",
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`);
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new Error(`重定向地址不合法：${location}`);
      }
      if (hop === 3) throw new Error("重定向超过 3 跳，已中止");
      // 每一跳都要做 DNS 复查：入口是公网域名、302 指向 DNS 解析到内网的域名时，
      // 字符串层校验看不出来（DNS rebinding），只看入口就会把 SSRF 放过去。
      await assertPublicUrlDeep(next, allowPrivateSourcesForIngest(), {
        rejectNonDefaultPort: true,
      });
      current = next;
      continue;
    }
    if (!res.ok) {
      if (RETRYABLE_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        throw new RetryableHttpError(res.status, parseRetryAfterMs(res.headers.get("retry-after")));
      }
      throw new Error(`HTTP ${res.status}`);
    }
    return readTextLimited(res);
  }
  throw new Error("重定向超过 3 跳，已中止");
}

/** fetchImpl 只用于回归测试注入桩，生产调用仍走全局 fetch */
export async function fetchText(
  url: string,
  fetchImpl: typeof fetch = fetch,
  extraHeaders?: Record<string, string>,
  opts?: FetchTextOptions
): Promise<string> {
  // 入口 URL 先做 DNS 复查：域名解析到内网地址在字符串校验层是看不出来的（重试不重复查入口）
  await assertPublicUrlDeep(url, allowPrivateSourcesForIngest());

  const rawRetries = opts?.retries;
  const maxRetries =
    typeof rawRetries === "number" && Number.isFinite(rawRetries)
      ? Math.max(0, Math.floor(rawRetries))
      : 2;
  const rawDelay = opts?.retryDelayMs;
  const retryDelayMs =
    typeof rawDelay === "number" && Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : 300;
  const sleep = opts?.sleep ?? defaultSleep;

  let failed = 0;
  for (;;) {
    try {
      return await fetchOnce(url, fetchImpl, extraHeaders);
    } catch (err) {
      failed++;
      if (failed > maxRetries || !isTransientFetchError(err)) throw err;
      // Retry-After（已封顶 2s）优先；否则按 retryDelayMs * 第几次失败 线性退避
      const waitMs =
        err instanceof RetryableHttpError && err.retryAfterMs !== null
          ? err.retryAfterMs
          : retryDelayMs * failed;
      await sleep(waitMs);
    }
  }
}

function hostOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** 详情页拿到挑战/校验页的特征：此时页面是 200 且「正文为空」，不识别就会当成无内容帖 */
const WAF_PAGE_RE = /安全校验|人机校验|访问验证|waf\/captcha|Just a moment|cf-challenge|\/waf\?/i;
const SESSION_COOKIE_TTL = 10 * 60_000;
/** 负缓存：首页没下发 Cookie 也要记住，否则每条详情前都先打一次首页（WAF 站点等于自找封禁） */
const COOKIE_NEGATIVE_TTL = 60_000;
const sessionCookieCache = new Map<string, { cookie: string; at: number }>();
/** 同一 origin 的首页请求合并：15 个源并发跑时不至于同时打 15 次首页 */
const cookieInFlight = new Map<string, Promise<string>>();

async function fetchHomeCookie(origin: string): Promise<string> {
  try {
    await assertPublicUrlDeep(`${origin}/`, allowPrivateSourcesForIngest());
    const res = await fetch(`${origin}/`, {
      headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": "zh-CN,zh;q=0.9" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const raw = res.headers.getSetCookie?.() ?? [];
    await res.body?.cancel().catch(() => {});
    return raw.map((c) => c.split(";")[0]).join("; ");
  } catch {
    return "";
  }
}

/** 取首页 Set-Cookie（聚合站常常靠这个 Cookie 才放行详情页）；空结果也缓存 60s */
async function homeCookie(origin: string): Promise<string> {
  if (!origin) return "";
  const cached = sessionCookieCache.get(origin);
  const ttl = cached?.cookie ? SESSION_COOKIE_TTL : COOKIE_NEGATIVE_TTL;
  if (cached && Date.now() - cached.at < ttl) return cached.cookie;

  const running = cookieInFlight.get(origin);
  if (running) return running;

  const task = (async () => {
    try {
      const cookie = await fetchHomeCookie(origin);
      sessionCookieCache.set(origin, { cookie, at: Date.now() });
      return cookie;
    } finally {
      cookieInFlight.delete(origin);
    }
  })();
  cookieInFlight.set(origin, task);
  return task;
}

/**
 * 抓详情页（带同源会话）。
 *
 * cjx8 这类聚合站对详情页做了 WAF：首次无 Cookie 会 302 到 `/waf` 校验页，
 * 老实现直接 `fetchText` 只会拿到校验页，正文为空 → 帖子无图无链接还看不出报错。
 * 这里按 origin 缓存首页 Cookie（10 分钟 / 空结果 60 秒），命中挑战页换一次 Cookie 重试。
 */
async function fetchDetailPage(url: string, referer: string): Promise<string> {
  const origin = hostOrigin(url);
  const request = (value: string) =>
    fetchText(url, fetch, { ...(value ? { Cookie: value } : {}), Referer: referer });

  let cookie = origin ? await homeCookie(origin) : "";
  let html = await request(cookie);
  if (origin && WAF_PAGE_RE.test(html.slice(0, 4000))) {
    // 缓存的 Cookie 可能已过期：删掉强制重取一次（负缓存会挡住对首页的雪崩式重试）
    sessionCookieCache.delete(origin);
    cookie = await homeCookie(origin);
    html = await request(cookie);
    if (WAF_PAGE_RE.test(html.slice(0, 4000))) {
      // 带 Cookie 仍是挑战页：必须留痕，否则 WAF 加严那天全站帖会静默退回「缺图缺链接」
      console.warn(JSON.stringify({ event: "detail_waf", url, referer }));
    }
  }
  return html;
}

/* ------------------------------ demo ------------------------------ */

const DEMO_POOL: RawItem[][] = [
  [
    {
      title: "京东 维达抽纸24包 到手29.9 需领99-20券",
      url: "https://www.jd.com",
      description:
        "京东超市维达抽纸 24 包，页面领 99-20 券后 29.9。\n下单前确认是否有 5 元运费券，PLUS 免运费。",
      platform: "京东",
      price: 29.9,
    },
    {
      title: "京东家电以旧换新 国补20% 单件最高补2000",
      url: "https://www.jd.com",
      description: "家电品类国补 20%，单件上限 2000，旧机可上门回收，不限品牌。",
      platform: "京东",
      price: null,
    },
    {
      title: "京东京造洗衣凝珠60颗 12.9 叠plus价更低",
      url: "https://www.jd.com",
      description: "京造凝珠 60 颗装，活动价 12.9，PLUS 再减 2 元。",
      platform: "京东",
      price: 12.9,
    },
    {
      title: "京东试用每日0点更新 免费申请",
      url: "",
      description: "京东试用每天 0 点更新，中签后付邮费，适合囤小样。",
      platform: "京东",
      price: 0,
    },
  ],
  [
    {
      title: "拼多多 金煌芒5斤 19.9 坏果包赔",
      url: "https://www.pinduoduo.com",
      description: "产地直发，5 斤装 19.9，坏果包赔，介意个头小的慎拍。",
      platform: "拼多多",
      price: 19.9,
    },
    {
      title: "拼多多百亿补贴 洗衣液4kg 29.9 整点加补",
      url: "https://www.pinduoduo.com",
      description: "百亿补贴整点加补，4kg 装 29.9，部分地区包邮。",
      platform: "拼多多",
      price: 29.9,
    },
    {
      title: "拼多多多人团 抽纸30包 23.9 折0.79每包",
      url: "https://www.pinduoduo.com",
      description: "需 3 人成团，30 包装 23.9，折合 0.79 一包。",
      platform: "拼多多",
      price: 23.9,
    },
  ],
  [
    {
      title: "淘宝超级红包 每日三次 最高1111元",
      url: "https://www.taobao.com",
      description: "淘宝 App 搜「超级红包」，每天三次机会，可叠店铺券使用。",
      platform: "淘宝",
      price: null,
    },
    {
      title: "天猫超市满199-35 可叠品类券",
      url: "https://www.taobao.com",
      description: "猫超满 199 减 35，叠加品类券与 88VIP 折扣更低。",
      platform: "淘宝",
      price: null,
    },
    {
      title: "淘宝签到连续7天得5元红包",
      url: "https://www.taobao.com",
      description: "签到入口在淘宝首页「领红包」，连续 7 天给 5 元无门槛。",
      platform: "淘宝",
      price: null,
    },
  ],
];

function demoItems(source: Source): RawItem[] {
  let deck = 0;
  try {
    deck = Number(JSON.parse(source.config || "{}").deck ?? 0) % DEMO_POOL.length;
  } catch {
    deck = source.id % DEMO_POOL.length;
  }
  const pool = DEMO_POOL[deck] ?? DEMO_POOL[0];
  // 每次随机取 2-3 条，制造增量；同时必带一条固定标题用于验证去重
  const shuffled = [...pool]
    .sort(() => Math.random() - 0.5)
    .slice(0, 2 + Math.floor(Math.random() * 2));
  const repeat = pool[pool.length - 1];
  return [...shuffled, repeat];
}

/* ------------------------------ rss ------------------------------ */

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

async function rssItems(source: Source): Promise<RawItem[]> {
  const cfg = (() => {
    try {
      return JSON.parse(source.config || "{}") as Record<string, string>;
    } catch {
      return {} as Record<string, string>;
    }
  })();
  const limit = Math.min(Number(cfg.limit ?? 20) || 20, 50);
  const xml = await fetchText(source.url);
  const items = parseFeedItems(xml);

  return items
    .slice(0, limit)
    .map((item) => {
      const rawHtml = item.description;
      // RSS 正文里的第一张图就是配图；之前只映射 title/link/description，少数派源 29 条全 0 图
      const imgTag = /<img\b[^>]*?(?:src|data-src)\s*=\s*["']([^"']+)["']/i.exec(rawHtml);
      let image = imgTag?.[1]?.trim() ?? "";
      if (image && !/^https?:\/\//i.test(image)) {
        try {
          image = new URL(image, item.url || source.url).toString();
        } catch {
          image = "";
        }
      }
      return {
        title: item.title,
        url: item.url,
        description: item.description,
        image: image || undefined,
        platform: source.platform || undefined,
        author: item.author,
        publishedAt: item.publishedAt,
      };
    })
    .filter((i: RawItem) => i.title);
}

/* ------------------------------ json ------------------------------ */

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

async function jsonItems(source: Source): Promise<RawItem[]> {
  const cfg = JSON.parse(source.config || "{}") as Record<string, string>;
  const text = await fetchText(source.url);
  const data = JSON.parse(text);
  const list = asArray(getPath(data, cfg.itemsPath || "data") as unknown[]);
  return list
    .slice(0, 30)
    .map((item) => {
      const title = String(getPath(item, cfg.titlePath || "title") ?? "").trim();
      const url = String(getPath(item, cfg.urlPath || "url") ?? "").trim();
      const desc = String(getPath(item, cfg.descPath || "description") ?? "").trim();
      return {
        title,
        url,
        description: desc,
        platform: cfg.platform || source.platform || undefined,
      };
    })
    .filter((i) => i.title);
}

/* ------------------------------ html ------------------------------ */

async function htmlItems(
  source: Source,
  knownUrls?: Set<string>,
  knownTitles?: Set<string>
): Promise<RawItem[]> {
  const cfg = JSON.parse(source.config || "{}") as Record<string, any>;
  const out: RawItem[] = [];
  const itemSel = cfg.item || "article";
  const limit = Math.min(Number(cfg.limit ?? 30) || 30, 100);
  const exclude = String(cfg.excludeCategories ?? "")
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
  // 来源站会给失效/过期条目加标记（线报酷是 class="... xb-st-dead"），默认跳过
  const skipDead = cfg.skipDead !== false;
  const deadRe = new RegExp(String(cfg.deadClassPattern ?? "(^|\\s)[\\w-]*dead(\\s|$)"));
  // 论坛/小组类栏目的质量门：太短的闲聊（「20点」「ios 27可以地区了」）直接丢
  const minTitleLength = Number(cfg.minTitleLength ?? 0) || 0;
  const dealRe = cfg.requireDeal
    ? new RegExp(String(cfg.dealPattern ?? DEFAULT_DEAL_PATTERN))
    : null;
  // 有些聚合站把博主名写死在频道页、标题前面还带一个频道字（「妖」「菜」），
  // 这里统一在采集层还原作者/标题/原文时间，避免再为每个站写专用 fetcher
  const authorConst = cfg.authorConst ? String(cfg.authorConst) : "";
  const titleStripRe = cfg.titleStripRegex ? new RegExp(String(cfg.titleStripRegex), "g") : null;
  // 聚合栏目里会混着几十个作者：只截列表前 N 条会让排在后面的人一直采不到，
  // 配 maxPerAuthor 后按作者限流，配合较大的 limit 就能覆盖整页作者
  const maxPerAuthor = Number(cfg.maxPerAuthor ?? 0) || 0;
  const perAuthor = new Map<string, number>();
  // 翻页：一页 100 条只够覆盖最近的作者，更新慢的博主（天涯花花这类）在更深的页里
  const pageUrls = buildPageUrls(source.url, {
    pages: Number(cfg.pages ?? 1) || 1,
    pageUrl: cfg.pageUrl ? String(cfg.pageUrl) : undefined,
  });
  // pageDelayMs 非数字时 Number() 得 NaN，旧写法 Math.max(0, NaN) === NaN，
  // await setTimeout(NaN) 等价 0ms，等于静默关掉翻页限速
  const rawPageDelay = Number(cfg.pageDelayMs);
  const pageDelay = Number.isFinite(rawPageDelay) && rawPageDelay > 0 ? rawPageDelay : 400;
  const seenUrls = new Set<string>();

  for (let pageIndex = 0; pageIndex < pageUrls.length; pageIndex++) {
    if (out.length >= limit) break;
    if (pageIndex > 0 && pageDelay) await new Promise((r) => setTimeout(r, pageDelay));

    let html: string;
    try {
      html = await fetchText(pageUrls[pageIndex]);
    } catch (err) {
      // 第 1 页抓不到必须抛：静默 break 会让 5xx/403/超时被记成「成功但 0 条」，
      // 后台 ok_runs 照涨、error 为空，采集中断了都看不出来。后续页失败才算「没有下一页」
      if (pageIndex === 0) throw err;
      break;
    }
    const $ = cheerio.load(html);
    // 只统计「结构上匹配」的条目数，用来判断是不是翻到底了；
    // 不能看「实际收了几条」——整页都是已入库的老帖时那条数也是 0
    let matchedOnPage = 0;

    $(itemSel).each((_, el) => {
      if (out.length >= limit) return false;
      const node = $(el);
      // 不再直接丢弃：dead 标记要回传给 ingest，用于自动更新**已入库**帖的失效评分
      const isDead = deadRe.test(node.attr("class") ?? "");
      const titleNode = node.find(cfg.title || "a").first();
      const rawTitle =
        (cfg.titleAttr ? titleNode.attr(cfg.titleAttr) : titleNode.text())?.trim() ?? "";
      const title = titleStripRe ? rawTitle.replace(titleStripRe, "").trim() : rawTitle;
      const linkNode = node.find(cfg.link || "a").first();
      const href = linkNode.attr("href") || "";
      const descNode = cfg.desc ? node.find(cfg.desc).first() : null;
      const desc = descNode?.length
        ? (cfg.descAttr ? (descNode.attr(String(cfg.descAttr)) ?? "") : descNode.text()).trim()
        : "";
      const platformFromDom = cfg.platformSelector
        ? node.find(String(cfg.platformSelector)).first().text().trim()
        : "";
      const category = cfg.category ? node.find(cfg.category).first().text().trim() : "";
      const author =
        authorConst ||
        (cfg.author === false
          ? ""
          : (
              node
                .find(cfg.author || "a")
                .first()
                .attr(cfg.authorAttr || "data-louzhu") ?? ""
            ).trim());
      // 原文时间优先：补历史存档时不要把 5 天前的线报标成「刚刚」。
      // 兼容到分钟精度（ixbk 的 data-time 是 YYYY-MM-DD HH:mm），缺秒补 :00
      const timeNode = cfg.publishedAt ? node.find(String(cfg.publishedAt)).first() : null;
      const rawTime = timeNode?.length
        ? cfg.publishedAtAttr
          ? (timeNode.attr(String(cfg.publishedAtAttr)) ?? "")
          : timeNode.text()
        : "";
      const timeMatch = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?::(\d{2}))?$/.exec(rawTime.trim());
      const publishedAt = timeMatch
        ? timeMatch[2]
          ? rawTime.trim()
          : `${rawTime.trim()}:00`
        : undefined;
      const rawPrice = cfg.priceAttr ? linkNode.attr(cfg.priceAttr) : undefined;
      const price =
        rawPrice !== undefined && rawPrice !== "" && !Number.isNaN(Number(rawPrice))
          ? Number(rawPrice)
          : undefined;

      if (!title || !href) return;
      if (category && exclude.includes(category)) return;
      if (title.length < minTitleLength) return;
      if (dealRe && !dealRe.test(`${title} ${desc}`)) return;
      matchedOnPage++;

      let url = href;
      try {
        url = new URL(href, pageUrls[pageIndex]).toString();
      } catch {
        url = href;
      }
      // 已入库/本批重复的条目不占作者配额：否则配额会被首页那些老帖吃光，深页的博主永远轮不到。
      // knownTitles 拦「换 URL 重发」的置顶/bump 帖（赚客吧这类），必须在扣 maxPerAuthor 配额之前
      if (knownUrls?.has(url)) {
        // 已入库且源站这次标了失效：只回传标记，供 ingest 更新失效评分（不占配额、不抓详情）
        if (isDead) {
          seenUrls.add(url);
          out.push({
            title,
            url,
            author: author || undefined,
            category: category || undefined,
            dead: true,
          });
        }
        return;
      }
      // 源站已标失效的**新**条目仍按旧语义不采（skipDead=false 的源除外）
      if (isDead && skipDead) return;
      if (knownTitles?.has(normalizeTitle(title))) return;
      if (seenUrls.has(url)) return; // 翻页时首尾可能重叠
      if (maxPerAuthor > 0 && author) {
        const picked = perAuthor.get(author) ?? 0;
        if (picked >= maxPerAuthor) return;
        perAuthor.set(author, picked + 1);
      }
      seenUrls.add(url);
      out.push({
        title,
        url,
        description: desc || undefined,
        platform: cfg.platform || platformFromDom || source.platform || undefined,
        category: category || undefined,
        author: author || undefined,
        price,
        publishedAt,
      });
    });

    if (matchedOnPage === 0) {
      // 第一页连一个「结构匹配」的条目都没有，几乎一定是选择器失效 / 被风控，
      // 而不是「翻到底了」。静默 break 会让 source_runs 记成 ok、后台看不出异常
      // （实测源站改版后可以连续数天 0 条而无人发现）。
      if (pageIndex === 0 && out.length === 0) {
        throw new Error(
          `解析 0 条：${source.url} 第一页未匹配到 ${itemSel}，请检查选择器或源站是否改版`
        );
      }
      break;
    }
  }

  // 二次抓取：进详情页取正文，顺便补平台与价格（仅限配置了 detail 的源）
  if (cfg.detail && out.length) {
    const detailSelector = cfg.detailSelector || ".article-content";
    /**
     * 兜底选择器只允许「明确的正文容器」。
     *
     * 绝不能再放 `article` / `main`：这两者把标题、作者行、楼层号与整个评论区一起包进来，
     * 正文会变成「商品描述 + 白菜楼主2026-11-14 21:10:37广东 + 42 条评论」，
     * 而且长度轻松超过 1500 字触发截断（2026-11-15 实测 64 条新增里大批命中）。
     * 列表顺序仍保留 detailSelector 优先，兜底只在主容器取不到时按配置追加。
     */
    const fallbacks = [
      detailSelector,
      String(cfg.detailFallback || ""),
      ".article-content",
      ".entry-content",
      ".post-content",
    ].filter(Boolean);
    // Number("abc") → NaN，Math.max(0, NaN) === NaN，setTimeout(NaN) 等价 0ms：
    // 一个配错的 detailDelayMs 会静默关掉详情页限速（与 :307-310 的 pageDelay 同一坑）。
    const rawDetailDelay = Number(cfg.detailDelayMs ?? 250);
    const delay = Number.isFinite(rawDetailDelay) && rawDetailDelay >= 0 ? rawDetailDelay : 250;
    // 详情页是逐条请求（有 delay），默认只抓前 10 条；需要覆盖更多作者时按源配置放宽。
    // 上限放到 60：列表一轮可达 100+ 条，卡在 40 会让第 41 条起继续入库 tooltip 快照，
    // 表现为「有正文没图、链接是『网页链接』四个字」。成本侧由各源 detailLimit 与
    // detailDelayMs 控制，worker 300s 截断的条目下一轮会重新采到（延迟而非丢失）。
    const detailLimit = Math.min(Number(cfg.detailLimit ?? 10) || 10, 80);
    /**
     * 详情目标按「最缺正文的优先」排，而不是直接截断列表前 N 条。
     *
     * 列表 tooltip 为空或只有几个字的条目，正是「正文只存在于详情页」的那批；
     * 按列表顺序截 40 条时，排在后面的一入库就永久停在「正文=标题」，
     * 详情页只剩一行重复标题（2026-11-15 用户反馈的「乔丹卫衣 30.83元」即此类）。
     * Array.prototype.sort 在 V8 是稳定排序，同组内仍保持列表顺序。
     */
    const needBody = (it: RawItem) => (it.description ?? "").trim().length < 40;
    // 失效条目不抓详情：它们只是用来回传 dead 标记，白抓一次详情页既浪费时间也增加对源站请求
    const fetchable = out.filter((it) => !it.dead);
    const detailTargets =
      cfg.detailPriority === false
        ? fetchable.slice(0, detailLimit)
        : [...fetchable]
            .sort((a, b) => Number(needBody(b)) - Number(needBody(a)))
            .slice(0, detailLimit);

    for (const item of detailTargets) {
      if (!item.url) continue;
      try {
        // 带同源 Cookie：cjx8 这类站详情页无 Cookie 会 302 到 /waf 校验页，
        // 拿到的是「200 但正文为空」，帖子会静默变成无图无链接
        const page = await fetchDetailPage(item.url, source.url);
        const $d = cheerio.load(page);

        // 上游评论与正文同一次请求：不额外增加对来源站的请求数
        if (cfg.comments) {
          const comments = parseIxbkComments(page);
          if (comments.length) item.comments = comments;
        }

        // 正文必须保留 <a href> 的明文地址：锚文本常常只有「网页链接」四个字，
        // 用 .text() 取会把商品/领券链接丢光，pickShopLink 只能退回来源页
        const collect = (sel: string) => {
          const node = $d(sel).first();
          if (!node.length) return { node: null, text: "" };
          return { node, text: detailHtmlToText(node.html() ?? "", item.url ?? "") };
        };

        // 先用配置的选择器；取不到足够正文才逐个兜底，且取「第一个够用的」，
        // 不能取最长——article/main 会把整页导航和评论区一起带进来。
        // 条目外链到原站（值得买 → smzdm.com）时按 host 换容器，否则永远是空正文
        let picked = collect(detailSelectorFor(item.url, detailSelector));
        if (picked.text.length < 40) {
          for (const sel of fallbacks.slice(1)) {
            const candidate = collect(sel);
            if (candidate.text.length >= 40) {
              picked = candidate;
              break;
            }
          }
        }

        const best = picked.text;
        const bestNode = picked.node;
        // 标题：详情页 <h1> 才是完整标题，列表 span 常是站方压缩版（只增不减）
        const detailTitle = ($d("#title").first().text() || $d("h1").first().text() || "").trim();
        if (detailTitle) item.title = preferFullerTitle(detailTitle, item.title);
        // 正文：详情页比 tooltip 更完整才覆盖；但 tooltip 带「网页链接 / [图] / ..」
        // 这类占位时，即使详情更短也是更干净的版本，必须换掉
        const prevDesc = item.description ?? "";
        // 「…展开」是列表 tooltip 的截断快照控件文案（同 src/lib/post-cta.ts 的 isTruncatedSnapshot），
        // 命中时详情正文即使更短也必须覆盖，否则假按钮与省略号会永久留在库里
        const prevPolluted = /网页链接|\[图\]|\.\.\s*$|(?:…|\.{2,})\s*展开(?:全文)?\s*$/.test(
          prevDesc
        );
        if (best.length > 20 && (best.length >= prevDesc.length || prevPolluted)) {
          item.description = best;
          if (!item.platform) item.platform = detectPlatform(best) || undefined;
          if (item.price === null || item.price === undefined) {
            // 详情正文只认强到手语境，不能用宽松 extractPrice（会把正文里的原价/门槛数字当到手价）
            item.price = extractPriceFromContent(best);
          }
        } else if (best.length <= 20) {
          // 详情页 200 但正文容器取不到：WAF 改版时全站帖会静默退回 tooltip，必须留痕
          console.warn(JSON.stringify({ event: "detail_empty", url: item.url }));
        }

        // 首图：优先取正文容器里的，取不到再看整页 og:image
        const pickImg = () => {
          const base = item.url ?? "";
          const srcs: string[] = [];
          if (bestNode) {
            bestNode.find("img").each((_, el) => {
              const src = $d(el).attr("src") || $d(el).attr("data-src") || "";
              if (src) srcs.push(src);
            });
          }
          const og = $d('meta[property="og:image"]').attr("content");
          // og:image 常常是站点统一封面（实测 46 条详情正文 0 个 img，却都落到 og-cover.png），
          // 把它当线报配图会把「一张假图」铺满整个列表，宁可留空。
          const isGenericCover =
            /og[-_]?cover|cover\.(png|jpe?g|webp)|default[-_]?(cover|image)|logo|\/zb_users\/theme\/|placeholder|share[-_]?img/i.test(
              og ?? ""
            );
          if (og && !isGenericCover) srcs.push(og);
          for (const src of srcs) {
            if (!src || src.startsWith("data:")) continue;
            if (/\.(gif|svg)(\?|$)/i.test(src)) continue;
            // 代理图（搜狗缩略图 / 豆瓣代理）先还原内层原图，内层非 https 直接跳过
            const proxied = resolveProxiedImage(src, base);
            if (proxied === null) continue;
            try {
              const abs = new URL(proxied ?? src, base).toString();
              if (isStorableImage(abs)) return abs;
            } catch {
              /* 忽略非法 URL */
            }
          }
          return "";
        };
        const image = pickImg();
        if (image) item.image = image;

        // 多图：正文容器里的原图（微博 mw2000 / 线报站配图）统一走纯函数过滤
        if (bestNode) {
          const gallery = extractStorableImages(bestNode.html() ?? "", item.url, 9);
          if (gallery.length) {
            item.images = gallery;
            item.image = gallery[0];
          }
        }
      } catch (err) {
        // 单条详情失败不影响整批，但必须留痕：静默 catch 会让「正文缺失 + 无评论」
        // 这类症状永远没有日志可查（只能靠用户肉眼发现）
        console.warn(
          JSON.stringify({
            event: "detail_failed",
            url: item.url,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
      }
      if (delay) await new Promise((r) => setTimeout(r, delay));
    }
  }

  return out;
}

/* ------------------------------ weibo ------------------------------ */

async function weiboItems(
  source: Source,
  knownUrls?: Set<string>,
  knownTitles?: Set<string>
): Promise<RawItem[]> {
  const cfg = (() => {
    try {
      return JSON.parse(source.config || "{}") as Record<string, string>;
    } catch {
      return {} as Record<string, string>;
    }
  })();
  const limit = Math.min(Number(cfg.limit ?? 12) || 12, 30);
  const mode = cfg.mode || "search";
  const splitList = (value?: string) =>
    String(value ?? "")
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);

  const posts =
    mode === "hot"
      ? await weiboHotSearch(limit)
      : mode === "timeline"
        ? await weiboHotTimeline(limit)
        : mode === "author"
          ? // 按博主定向：有登录 Cookie 就拉时间线，没有就用「昵称搜索 + 只留本人」兜底
            await searchWeiboAuthor({
              names: splitList(cfg.names ?? cfg.name),
              uids: splitList(cfg.uids ?? cfg.uid),
              keywords: splitList(cfg.keywords),
              limit,
              pages: Number(cfg.searchPages ?? 2) || 2,
            })
          : await searchWeibo(cfg.keyword || "线报", limit);

  const exclude = (cfg.excludeKeywords ?? "")
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  // 微博噪音：纯转发链、抽奖助力、纯互动话术
  const JUNK =
    /(\/\/@|\/\/\s*@|抽奖|抽个|抽中|抽到|好运来袭|洗洗眼|复活|助力|接龙|互粉|帮我|蹲一个|转发微博|关注我|我猜对)/;
  // 必须有明确的「价格/优惠机制」信号，避免把娱乐话题当线报
  const DEAL_HINT =
    /([¥￥]\s*\d+|\d+(?:\.\d+)?\s*元|券|折|立减|满\s*\d+|到手|补贴|津贴|秒杀|特价|直降|清仓|免单|口令|密令|红包|优惠|免配送费|半价|便宜|拍\s*\d+\s*件)/;

  return posts
    .filter((p) => {
      const text = p.text;
      if (exclude.some((word) => text.includes(word))) return false;
      if (JUNK.test(text)) return false;
      if (text.replace(/\s+/g, "").length < 12) return false;
      // 只有 search 模式强制「价格/优惠信号」；hit/timeline/author 不套这条
      if (mode === "search" && !DEAL_HINT.test(text)) return false;
      // 已入库的直接在这里挡掉：否则 fetched 恒等于接口原始条数，后台只看到
      // 「抓到 20 条、新增 0 条」，分不清是去重生效还是源本身没新内容。
      if (knownUrls?.has(p.url)) return false;
      const oneLine = text.replace(/\s+/g, " ").trim();
      const preview = oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
      if (knownTitles?.has(normalizeTitle(preview))) return false;
      return true;
    })
    .map((p) => {
      const oneLine = p.text.replace(/\s+/g, " ").trim();
      const title =
        mode === "hot"
          ? `微博热搜：${oneLine}`
          : oneLine.length > 60
            ? `${oneLine.slice(0, 60)}…`
            : oneLine;
      return {
        title,
        url: p.url,
        description: `${p.text}\n\n作者：@${p.author}${p.createdAt ? ` · ${p.createdAt}` : ""}`,
        category: cfg.category || "微博线报",
        author: p.author || undefined,
        platform: cfg.platform || undefined,
        image: p.pics[0] || undefined,
        images: p.pics.length ? p.pics.slice(0, 9) : undefined,
        publishedAt: weiboStamp(p.createdAt),
      };
    });
}

export async function fetchSource(
  source: Source,
  opts: { knownUrls?: Set<string>; knownTitles?: Set<string> } = {}
): Promise<RawItem[]> {
  switch (source.type) {
    case "demo":
      return demoItems(source);
    case "rss":
      return rssItems(source);
    case "json":
      return jsonItems(source);
    case "html":
      return htmlItems(source, opts.knownUrls, opts.knownTitles);
    case "weibo":
      return weiboItems(source, opts.knownUrls, opts.knownTitles);
    case "openapi":
      return openapiItems(source);
    default:
      throw new Error(`未知的采集类型：${source.type}`);
  }
}
