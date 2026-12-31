/**
 * RSS 2.0 / Atom 解析（纯函数，零项目内依赖）。
 *
 * 单独成模块是为了让 node:test 直接 import 做单测：fetchers.ts 用了无扩展名相对导入，
 * 脱离 Next 解析链在 node --test 下加载不了。
 */
import { XMLParser } from "fast-xml-parser";

export type ParsedFeedItem = {
  title: string;
  url: string;
  description: string;
  author?: string;
  publishedAt?: string;
};

const BEIJING_OFFSET_MS = 8 * 3600_000;
const FUTURE_TOLERANCE_MS = 24 * 3600_000;

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** fast-xml-parser 节点取文本：兼容字符串、#text 对象、数组与未包 CDATA 的内嵌子节点 */
function nodeText(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number" || typeof node === "boolean") return String(node);
  if (Array.isArray(node)) {
    return node.map(nodeText).filter(Boolean).join("");
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if ("#text" in obj) return String(obj["#text"] ?? "");
    return Object.entries(obj)
      .filter(([key]) => !key.startsWith("@_"))
      .map(([, value]) => nodeText(value))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim());
}

function linkHref(node: unknown): string {
  if (typeof node === "string") return node.trim();
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    const href = obj["@_href"];
    if (typeof href === "string") return href.trim();
    const text = obj["#text"];
    if (typeof text === "string") return text.trim();
  }
  return "";
}

/** Atom link 数组优先 rel="alternate"，否则取首个 http(s) 的 @_href / 文本 */
function extractLink(node: unknown): string {
  const links = asArray(node);
  const alternate = links.find((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const rel = (entry as Record<string, unknown>)["@_rel"];
    return typeof rel === "string" && rel.trim().toLowerCase() === "alternate";
  });
  const ordered = alternate ? [alternate, ...links.filter((entry) => entry !== alternate)] : links;
  for (const entry of ordered) {
    const href = linkHref(entry);
    if (isHttpUrl(href)) return href;
  }
  return "";
}

function personName(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    for (const entry of node) {
      const name = personName(entry);
      if (name) return name;
    }
    return "";
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if ("name" in obj) {
      const name = personName(obj.name);
      if (name) return name;
    }
    if ("#text" in obj) return personName(obj["#text"]);
  }
  return "";
}

function cleanAuthor(raw: string): string | undefined {
  const text = raw
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .trim();
  return text || undefined;
}

function extractAuthor(item: Record<string, unknown>): string | undefined {
  for (const node of [item["dc:creator"], item.author]) {
    const name = cleanAuthor(personName(node));
    if (name) return name;
  }
  return undefined;
}

/** 去标签/实体后只用于比较「文本长度」，不改变返回给调用方的原始结构 */
function textWeight(value: string): number {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim().length;
}

/**
 * 正文：content:encoded（或 Atom content）与 description/summary 中取文本更长者。
 * 保留原始 HTML 结构（与旧 rssItems 的 RawItem.description 语义一致：入库侧 stripTags
 * 负责展示文本，extractAnchorHrefs 还依赖 <a href> 做转链）。
 */
function extractDescription(item: Record<string, unknown>): string {
  const content =
    [nodeText(item["content:encoded"]), nodeText(item.content)]
      .map((s) => s.trim())
      .find(Boolean) ?? "";
  const summary =
    [nodeText(item.description), nodeText(item.summary)].map((s) => s.trim()).find(Boolean) ?? "";
  if (!content) return summary;
  if (!summary) return content;
  return textWeight(content) > textWeight(summary) ? content : summary;
}

function formatBeijing(ms: number): string {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function parseFeedDate(raw: string): string | undefined {
  let text = raw.trim();
  if (!text) return undefined;
  // 无时区的 ISO 串按北京时间解释，避免部署机时区不同导致结果漂移
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)) {
    text = `${text.replace(" ", "T")}+08:00`;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return undefined;
  // 来源时间比当前还晚超过 1 天：时钟错乱/恶意置顶，宁可不要
  if (ms - Date.now() > FUTURE_TOLERANCE_MS) return undefined;
  return formatBeijing(ms);
}

/** pubDate（RFC822）→ Atom published/updated → dc:date，取第一个非空候选解析 */
function extractPublishedAt(item: Record<string, unknown>): string | undefined {
  for (const node of [item.pubDate, item.published, item.updated, item["dc:date"]]) {
    const raw = nodeText(node).trim();
    if (raw) return parseFeedDate(raw);
  }
  return undefined;
}

/**
 * 解析 RSS 2.0 / Atom feed，返回结构化的条目列表（只做解析，不做 limit/过滤）。
 */
export function parseFeedItems(xml: string): ParsedFeedItem[] {
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  const doc = parser.parse(xml || "") as Record<string, any>;

  const channelItems = asArray(doc?.rss?.channel?.item);
  const entries = asArray(doc?.feed?.entry);
  const rdfItems = asArray(doc?.["rdf:RDF"]?.item);
  const list = channelItems.length ? channelItems : entries.length ? entries : rdfItems;

  return list.map((rawItem) => {
    const item = (rawItem && typeof rawItem === "object" ? rawItem : {}) as Record<string, unknown>;
    const title = nodeText(item.title).trim();

    let url = extractLink(item.link);
    if (!url) {
      const guid = nodeText(item.guid).trim();
      // 只有 guid 本身就是 http(s) 链接才回退；urn:uuid: 之类直接丢弃
      if (isHttpUrl(guid)) url = guid;
    }

    const description = extractDescription(item);
    const author = extractAuthor(item);
    const publishedAt = extractPublishedAt(item);

    return {
      title,
      url,
      description,
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  });
}
