import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import type { Source } from "./types";
import { detectPlatform, extractPrice } from "./ai";
import { DEFAULT_DEAL_PATTERN } from "./deal-signal";
import { cleanDetailText } from "./detail-text";
import { extractStorableImages } from "./post-images";
import { buildPageUrls } from "./paging";
import { searchWeibo, searchWeiboAuthor, weiboHotSearch, weiboHotTimeline } from "./weibo";
import { assertPublicUrlDeep } from "./ssrf";
import { openapiItems } from "./fetchers-openapi";
import { readTextLimited } from "./read-text";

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
};

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36";

/** 标题标准化（去空白 + 小写）：与 ingest 侧 knownTitles 的建集合方式保持一致 */
function normalizeTitle(title: string): string {
  return title.replace(/\s+/g, "").toLowerCase();
}

/** 302/303/307 等重定向状态：fetch 用 redirect:"manual" 时需要逐跳复查 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** fetchImpl 只用于回归测试注入桩，生产调用仍走全局 fetch */
export async function fetchText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  // 入口 URL 先做 DNS 复查：域名解析到内网地址在字符串校验层是看不出来的
  await assertPublicUrlDeep(url);
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    // redirect:"manual" 关掉底层自动跳转：默认 follow 会对每一跳放行，
    // 「源站 302 跳内网/元数据地址」就成了 SSRF 绕过，必须逐跳复查
    const res = await fetchImpl(current, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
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
      await assertPublicUrlDeep(next, undefined, { rejectNonDefaultPort: true });
      current = next;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return readTextLimited(res);
  }
  throw new Error("重定向超过 3 跳，已中止");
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

function textOf(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return textOf(node[0]);
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if ("#text" in obj) return String(obj["#text"] ?? "");
  }
  return "";
}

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
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  const doc = parser.parse(xml) as Record<string, any>;

  const channelItems = asArray(doc?.rss?.channel?.item);
  const entries = asArray(doc?.feed?.entry);
  const list = channelItems.length ? channelItems : entries;

  return list
    .slice(0, limit)
    .map((item: any) => {
      const title = textOf(item.title).trim();
      let link = textOf(item.link).trim();
      if (!link && Array.isArray(item.link)) {
        link = textOf(item.link.find((l: any) => l?.["@_rel"] === "alternate") ?? item.link[0]);
      }
      if (!link && item.guid) link = textOf(item.guid);
      const rawHtml = String(item["content:encoded"] ?? item.description ?? item.summary ?? "");
      const desc = textOf(item.description || item.summary || item["content:encoded"]).trim();
      // RSS 正文里的第一张图就是配图；之前只映射 title/link/description，少数派源 29 条全 0 图
      const imgTag = /<img\b[^>]*?(?:src|data-src)\s*=\s*["']([^"']+)["']/i.exec(rawHtml);
      let image = imgTag?.[1]?.trim() ?? "";
      if (image && !/^https?:\/\//i.test(image)) {
        try {
          image = new URL(image, link || source.url).toString();
        } catch {
          image = "";
        }
      }
      return {
        title,
        url: link,
        description: desc,
        image: image || undefined,
        platform: source.platform || undefined,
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
      if (skipDead && deadRe.test(node.attr("class") ?? "")) return;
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
      if (knownUrls?.has(url)) return;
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
    // 主选择器取不到时依次兜底，取最长的一段（部分来源站的正文容器不统一）
    const fallbacks = [detailSelector, ".article-content", ".content", "article", "main"];
    // Number("abc") → NaN，Math.max(0, NaN) === NaN，setTimeout(NaN) 等价 0ms：
    // 一个配错的 detailDelayMs 会静默关掉详情页限速（与 :307-310 的 pageDelay 同一坑）。
    const rawDetailDelay = Number(cfg.detailDelayMs ?? 250);
    const delay = Number.isFinite(rawDetailDelay) && rawDetailDelay >= 0 ? rawDetailDelay : 250;
    // 详情页是逐条请求（有 delay），默认只抓前 10 条；需要覆盖更多作者时按源配置放宽
    const detailLimit = Math.min(Number(cfg.detailLimit ?? 10) || 10, 40);

    for (const item of out.slice(0, detailLimit)) {
      if (!item.url) continue;
      try {
        const page = await fetchText(item.url);
        const $d = cheerio.load(page);

        const collect = (sel: string) => {
          const node = $d(sel).first();
          if (!node.length) return { node: null, text: "" };
          node.find("script,style,noscript").remove();
          return { node, text: cleanDetailText(node.text()) };
        };

        // 先用配置的选择器；取不到足够正文才逐个兜底，且取「第一个够用的」，
        // 不能取最长——article/main 会把整页导航和评论区一起带进来
        let picked = collect(detailSelector);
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
        if (best.length > 20) {
          item.description = best;
          if (!item.platform) item.platform = detectPlatform(best) || undefined;
          if (item.price === null || item.price === undefined) {
            item.price = extractPrice(best);
          }
        }

        // 首图：优先取正文容器里的，取不到再看整页 og:image
        const pickImg = () => {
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
            try {
              const abs = new URL(src, item.url).toString();
              if (abs.startsWith("http")) return abs;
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
      } catch {
        /* 单条详情失败不影响整批 */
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

/** 微博 createdAt（zh-CN 本地串，如 2026/11/4 09:30:05）→ 库内统一格式，非法返回 undefined */
function weiboStamp(raw: string): string | undefined {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return undefined;
  const pad = (s: string) => s.padStart(2, "0");
  return `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4])}:${m[5]}:${m[6]}`;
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
