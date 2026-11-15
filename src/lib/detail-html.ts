/**
 * 详情页正文 HTML → 纯文本，**保留外链明文**。
 *
 * 为什么不能直接用 `node.text()`：
 * 聚合站正文里的商品/领券链接全在 <a href> 里，`.text()` 只留锚文本
 * （cjx8 大量锚文本就是「网页链接」四个字），href 一丢：
 * 1) 详情页渲染不出可点链接（renderContent 只 linkify 正文里的 http 字面量）；
 * 2) `pickShopLink` / `convertAffiliateLinks` 拿不到 URL，只能退回来源页。
 *
 * 同源内链（`/link/{id}`、`/post/{id}`、站内推荐）只保留锚文本：
 * 这些是聚合站自己的跳转/联盟出口，落进正文既不可点（相对路径）又给对标站导流，
 * 且 `robots.txt` 明确 Disallow `/link/`，我们只展示不抓取。
 */
import * as cheerio from "cheerio";
import { cleanDetailText } from "./detail-text.ts";
import { stripTags } from "./html.ts";

/** 与 openapi 正文上限保持一致：单帖正文 1500 字已远超线报实际长度 */
const DEFAULT_MAX_CHARS = 1500;

export type DetailTextOptions = {
  /** 正文最大字符数（默认 1500），超出截断 */
  maxChars?: number;
};

/** 把块级元素与 <br> 变成换行，避免多段正文粘成一行 */
function markLineBreaks($: cheerio.CheerioAPI): void {
  $("br").replaceWith("<span>\n</span>");
  $("p,div,li,tr,h1,h2,h3,h4,blockquote,section").append("<span>\n</span>");
}

/** 锚文本：锚里可能整块包着 <div>/<br>，先打换行再取文本，否则多段会被粘成一行 */
function anchorLabel($: cheerio.CheerioAPI, node: cheerio.Cheerio<never>): string {
  const clone = node.clone() as unknown as cheerio.Cheerio<never>;
  clone.find("br").replaceWith("<span>\n</span>");
  clone.find("p,div,li,tr,h1,h2,h3,h4,blockquote,section").append("<span>\n</span>");
  return clone
    .text()
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function detailHtmlToText(
  html: string,
  baseUrl: string,
  options: DetailTextOptions = {}
): string {
  const raw = String(html ?? "");
  if (!raw) return "";
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  let origin = "";
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = "";
  }

  let text = raw;
  try {
    const $ = cheerio.load(raw);
    $("script,style,noscript,iframe,svg,form,button,input,textarea,select").remove();
    markLineBreaks($);

    $("a").each((_, el) => {
      const node = $(el);
      const href = (node.attr("href") ?? "").trim();
      const label = anchorLabel($, node as unknown as cheerio.Cheerio<never>);
      let absolute = "";
      // baseUrl 非法时 origin 为空：此时相对链接无法判断是否同源，一律只留文字，
      // 否则会拼出 `https://example.invalid/link/xxx` 这种假外链
      if (href && !href.startsWith("#") && origin && !/^(javascript|mailto|tel):/i.test(href)) {
        try {
          const url = new URL(href, baseUrl);
          const isHttp = url.protocol === "http:" || url.protocol === "https:";
          // 同源内链（/link/、/post/、站内推荐）只留锚文本：不可点且给对标站导流
          if (isHttp && url.origin !== origin) absolute = url.toString();
        } catch {
          /* 非法 href 只留锚文本 */
        }
      }
      // 锚文本本身就是 URL 时不要重复拼两遍
      const replacement = !absolute
        ? label
        : label && label !== absolute
          ? `${label} ${absolute}`
          : absolute;
      node.replaceWith($("<span>").text(replacement));
    });

    text = $("body").html() ?? $.root().html() ?? raw;
  } catch {
    // 解析失败退回原始字符串，交给 stripTags 兜底（宁可多几个标签字符，也不能丢正文）
    text = raw;
  }

  return cleanDetailText(stripTags(text), maxChars);
}

/**
 * 标题取更完整的那个：详情页 `<h1>` 是权威完整标题，列表 span 可能是站方压缩版。
 *
 * 规则「只增不减」：候选去掉末尾省略号后不比现有短才替换——同长也必须换，
 * 因为现有标题末尾的 `…` 是截断痕迹，长度相同意味着它本来就不该存在。
 */
export function preferFullerTitle(candidate: string, current: string): string {
  const next = String(candidate ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const prev = String(current ?? "").trim();
  if (!next) return prev;
  const strippedPrev = prev.replace(/…$/, "");
  return Array.from(next).length >= Array.from(strippedPrev).length ? next : prev;
}

/**
 * 目标站 → 正文容器。
 *
 * 详情容器要按「条目实际跳到哪个站」决定，而不是按「从哪个源抓的」：
 * 线报酷的若干栏目（值得买等）条目直接外链到原站 `www.smzdm.com/p/…`，
 * 拿线报酷的 `.article-content` 去套永远取不到（实测 214/214 条正文=标题）。
 * 只做 host 精确匹配，未命中就退回源配置，不做模糊/子串匹配以免误伤。
 */
const HOST_DETAIL_SELECTOR: Record<string, string> = {
  "www.smzdm.com": ".txt-detail",
  "m.smzdm.com": ".txt-detail",
  "post.smzdm.com": ".article-content",
};

export function detailSelectorFor(url: string | undefined | null, fallback: string): string {
  const raw = String(url ?? "").trim();
  if (!raw) return fallback;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return HOST_DETAIL_SELECTOR[host] ?? fallback;
  } catch {
    return fallback;
  }
}
