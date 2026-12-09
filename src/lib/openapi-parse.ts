import * as cheerio from "cheerio";
import { stripTags } from "./html.ts";
import { extractStorableImages } from "./post-images.ts";

/** cjx8 官方接口返回的单条线报（只声明会用到的字段） */
export type OpenapiPost = {
  id?: number | string;
  title?: string;
  content?: string;
  category?: string;
  platform?: string;
  user?: string;
  created_at?: string;
};

/** 与 fetchers.RawItem 结构兼容；单独声明是为了让纯解析函数不依赖 fetchers（避免循环） */
export type ParsedOpenapiItem = {
  title: string;
  url?: string;
  description?: string;
  platform?: string;
  category?: string;
  author?: string;
  image?: string;
  images?: string[];
  publishedAt?: string;
  /** stripTags 前捞出的绝对 href，只喂转链，不改 posts.content 的展示语义 */
  affiliateUrls?: string[];
};

const MAX_CONTENT = 4000;
const MAX_IMAGES = 9;
const CN_OFFSET_MS = 8 * 3600 * 1000;

/**
 * 正文 HTML → 纯文本，并把 <a href> 的地址以明文保留在锚文本后面。
 * 必须先抽图再剥标签（调用方 itemToRaw 的顺序），否则 <img> 会被 stripTags 删掉。
 * 保留 href 明文是转链的输入：ingest 里的 convertAffiliateLinks 只认正文中的 URL 字面量。
 */
export function htmlToText(html: string): string {
  const raw = (html ?? "").trim();
  if (!raw) return "";
  let text = raw;
  try {
    const $ = cheerio.load(raw);
    $("script,style,noscript").remove();
    $("a").each((_, el) => {
      const href = ($(el).attr("href") ?? "").trim();
      const label = $(el).text().replace(/\s+/g, " ").trim();
      const replacement = href ? (label && label !== href ? `${label} ${href}` : href) : label;
      $(el).replaceWith($("<span>").text(replacement));
    });
    text = $("body").html() ?? $.root().html() ?? raw;
  } catch {
    /* 解析失败就退回原始字符串，交给 stripTags 兜底 */
    text = raw;
  }
  return stripTags(text).slice(0, MAX_CONTENT);
}

/**
 * 上游正文里的 <a href> 可能是相对路径（如 /link/123）。
 * 在剥标签前按来源页 origin 还原成绝对 URL，只作为转链输入交给 ingest；
 * 不拼回 posts.content，避免改变正文展示、悬停预览与 FTS 语义。
 */
export function extractOpenapiAnchorHrefs(html: string, origin: string): string[] {
  const raw = (html ?? "").trim();
  if (!raw || !raw.includes("<a")) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  try {
    const $ = cheerio.load(raw);
    $("a").each((_, el) => {
      const href = ($(el).attr("href") ?? "").trim();
      if (!href) return;
      try {
        const url = new URL(href, origin);
        if (url.protocol !== "http:" && url.protocol !== "https:") return;
        const absolute = url.toString();
        if (!seen.has(absolute)) {
          seen.add(absolute);
          out.push(absolute);
        }
      } catch {
        /* 无效 href 直接忽略 */
      }
    });
  } catch {
    return [];
  }
  return out.slice(0, 20);
}

/** 上游 created_at → 库内统一格式；无法识别返回 undefined（ingest 会回落到抓取时间） */
export function normStamp(raw?: string): string | undefined {
  const s = String(raw ?? "").trim();
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return undefined;
  const p = (v: string) => v.padStart(2, "0");
  return `${m[1]}-${p(m[2])}-${p(m[3])} ${p(m[4])}:${m[5]}:${m[6] ?? "00"}`;
}

const IMG_ATTR = /((?:data-src|data-original|data-lazy-src|src)=["'])([^"']+)(["'])/gi;

/**
 * cjx8 的图片常被包一层代理：
 * - 自家 `/douban-proxy?sign=…&url=<encoded>`（sign 会过期）
 * - 搜狗缩略图 `img01.sogoucdn.com/v2/thumb/…?url=<encoded>`（搜索引擎缩略图，非原图）
 * 直接入库既不能长期显示，又会被「排除对标站图床」的规则整条丢掉。
 * 这里把 `url=` 里的原始 https 图地址还原出来，再交给后续过滤。
 */
function unwrapProxyImages(html: string, origin: string): string {
  return html.replace(IMG_ATTR, (whole: string, pre: string, src: string, post: string) => {
    try {
      const decoded = src.replace(/&amp;/g, "&").replace(/&#38;/g, "&");
      const u = new URL(decoded, origin);
      const isSogou = u.hostname === "sogoucdn.com" || u.hostname.endsWith(".sogoucdn.com");
      const isDoubanProxy = u.pathname === "/douban-proxy" || u.pathname.endsWith("/douban-proxy");
      if (!isSogou && !isDoubanProxy) return whole;
      const inner = u.searchParams.get("url");
      if (!inner) return whole;
      const real = new URL(inner);
      // 内层非 https（例如 http://img.zuanke8.cn）不能存：解包失败就把这张图整条丢掉，
      // 否则搜狗缩略图会被当原图入库，页面长期破图且无法回溯。
      return real.protocol === "https:" ? `${pre}${real.toString()}${post}` : `${pre}${post}`;
    } catch {
      return whole;
    }
  });
}

/** 单条上游数据 → 入库 RawItem；标题为空直接丢弃 */
export function itemToRaw(post: OpenapiPost, origin: string): ParsedOpenapiItem | null {
  const title = String(post.title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  if (!title) return null;

  const id = post.id === undefined || post.id === null ? "" : String(post.id).trim();
  const url = /^\d+$/.test(id) ? new URL(`/post/${id}`, origin).toString() : undefined;
  const html = unwrapProxyImages(String(post.content ?? ""), origin);
  // 只接受绝对 https 图；排除被 baseUrl 拼成对方站点的相对图（避免直连对标站图床 + 防盗链）
  const images = url
    ? extractStorableImages(html, url, MAX_IMAGES).filter(
        (u) => !u.startsWith(`${origin}/`) && u !== origin
      )
    : [];
  const affiliateUrls = extractOpenapiAnchorHrefs(html, url ?? origin);

  return {
    title,
    url,
    description: htmlToText(html),
    ...(affiliateUrls.length ? { affiliateUrls } : {}),
    platform:
      String(post.platform ?? "")
        .trim()
        .slice(0, 20) || undefined,
    category:
      String(post.category ?? "")
        .trim()
        .slice(0, 30) || undefined,
    author:
      String(post.user ?? "")
        .trim()
        .slice(0, 64) || undefined,
    image: images[0],
    images: images.length ? images : undefined,
    publishedAt: normStamp(post.created_at),
  };
}

/** 固定 +08 的 YmdHi，不依赖部署机 TZ / SITE_TZ（上游 minute 语义是 Asia/Shanghai） */
export function cnMinute(ms: number = Date.now()): string {
  const d = new Date(ms + CN_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(
    d.getUTCMinutes()
  )}`;
}

/**
 * 从游标之后规划本轮补采的分钟：只取「连续前缀」，最多 catchupMax 个。
 * 不能取最新 N 个——gap 超过上限时会跳过最老未采的分钟，游标越过即永久丢数据。
 */
export function planMinutes(cursor: string, target: string, catchupMax: number): string[] {
  if (!/^\d{12}$/.test(cursor) || cursor >= target) return [target];
  const out: string[] = [];
  const max = Math.max(1, catchupMax);
  for (let m = shiftMinute(cursor, 1); m <= target && out.length < max; m = shiftMinute(m, 1)) {
    out.push(m);
  }
  return out.length ? out : [target];
}

/** YmdHi（Asia/Shanghai 语义）→ 伪 UTC 毫秒，仅用于计算分钟差 */
export function minuteMs(minute: string): number {
  return Date.UTC(
    +minute.slice(0, 4),
    +minute.slice(4, 6) - 1,
    +minute.slice(6, 8),
    +minute.slice(8, 10),
    +minute.slice(10, 12)
  );
}

/** 两个 YmdHi 之间相差多少分钟；任一非法返回 0（调用方按「不跳变」处理） */
export function minutesBetween(from: string, to: string): number {
  if (!/^\d{12}$/.test(from) || !/^\d{12}$/.test(to)) return 0;
  return Math.max(0, Math.round((minuteMs(to) - minuteMs(from)) / 60_000));
}

/** 对 YmdHi 做分钟加减（12 位数字字符串字典序即时间序） */
export function shiftMinute(minute: string, delta: number): string {
  const pseudoUtc = Date.UTC(
    +minute.slice(0, 4),
    +minute.slice(4, 6) - 1,
    +minute.slice(6, 8),
    +minute.slice(8, 10),
    +minute.slice(10, 12)
  );
  const d = new Date(pseudoUtc + delta * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(
    d.getUTCMinutes()
  )}`;
}

/**
 * 构造 `/openapi/post` 请求 URL（文档：`token` + `minute` 必填，`category_id` 可选，
 * 多个用英文逗号分隔，省略或为空表示不限分类）。
 *
 * - `URLSearchParams.set` 负责编码，配置值里混入 `&` / `=` 也不会变成额外参数；
 * - `category_id` 只保留纯数字项，避免把非法配置原样发给上游；
 * - 返回值含 token，调用方不要把整条 URL 写进日志（错误消息统一走 `scrub()`）。
 */
export function openapiUrl(
  api: string | URL,
  token: string,
  minute: string,
  categoryIds = ""
): string {
  const url = new URL(String(api));
  url.searchParams.set("minute", minute);
  url.searchParams.set("token", token);
  const cats = categoryIds
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .join(",");
  if (cats) url.searchParams.set("category_id", cats);
  return url.toString();
}
