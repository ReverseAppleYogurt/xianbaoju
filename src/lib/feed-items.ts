import { plainText, stripTemplateLines } from "./html.ts";
import type { FeedPost } from "./types";

/**
 * 列表页只需要「摘要」用于悬停预览，没必要把整篇正文序列化进 RSC 载荷。
 * 截到 80 字：线报的关键信息（商品 + 价格 + 券）基本都在前两句里。
 */
const PREVIEW_CHARS = 80;

/** 存量库仍有带模板行的旧正文，摘要前先剥掉（公共实现见 html.ts） */
function preview(content: string): string {
  return plainText(stripTemplateLines(content), PREVIEW_CHARS);
}

/**
 * 公开 JSON 契约白名单（GET /api/feed 返回的 FeedItem）。
 *
 * 背景：FEED_SELECT 是 `SELECT p.*`，整行含 fingerprint、invalid_reason、
 * source_url、author、pv、clicks、clicks_clean、is_ad、status、created_at 等
 * 运营/内部字段，直接 `...p` 展开会把它们原样吐进公开 JSON，可被脚本批量拉取。
 * 本函数只输出白名单内的键，多给的键一律裁掉。
 *
 * 注意：新增公开字段必须先改 docs/openapi.json 的 FeedItem 契约，再改这里。
 */
/** 公开 JSON 契约字段（docs/openapi.json FeedItem 的 12 个声明字段之外的补充键见上） */
export type PublicFeedItem = Pick<
  FeedPost,
  | "id"
  | "title"
  | "content"
  | "image"
  | "platform"
  | "price"
  | "hot"
  | "is_pinned"
  | "published_at"
  | "comment_count"
  | "channel_slug"
  | "channel_name"
  | "channel_prefix"
  | "channel_color"
  | "monetizable"
  | "expires_at"
  | "expiry_confidence"
  | "invalid_score"
  | "invalid_reason"
>;

/**
 * 把整行帖子裁成公开 JSON 契约白名单（19 键）。
 * `content` 摘要由调用方算好传入（如 plainSummary(p.content, 300)），
 * 本函数只负责裁键，不做正文清洗。
 */
export function toPublicFeedItem(post: FeedPost, content: string): PublicFeedItem {
  return {
    id: post.id,
    title: post.title,
    content,
    image: post.image,
    platform: post.platform,
    price: post.price,
    hot: post.hot,
    is_pinned: post.is_pinned,
    published_at: post.published_at,
    comment_count: post.comment_count,
    // 空 slug 时 Feed 端回退为 span，不透出内部 channel_id
    channel_slug: post.channel_slug || "",
    channel_name: post.channel_name,
    channel_prefix: post.channel_prefix,
    channel_color: post.channel_color,
    monetizable: post.monetizable,
    expires_at: post.expires_at,
    expiry_confidence: post.expiry_confidence,
    invalid_score: post.invalid_score,
    invalid_reason: post.invalid_reason,
  };
}

/**
 * 把整行数据裁成「列表真正用到的字段」再传给客户端组件。
 *
 * 背景：Next 的 RSC flight 会把传给 client component 的 props 完整序列化进 HTML，
 * 而 `FeedPost` 有 24 个字段，其中 `source_url`（URL 较长）、`source_name`、
 * `coupon`、`created_at` 等在列表里完全没用到。实测每页 50 条时
 * 这部分冗余可达数 KB，属于纯浪费——裁成空值既保类型兼容，又让序列化体积显著下降。
 *
 * 详情页/收藏页不走这个函数，仍然拿完整字段。
 *
 * 列表需要可读频道名做 tooltip（频道票戳只有单字代号，看不懂来源），
 * 因此 channel_name 保留原值；channel_slug 也必须透传，供 Feed 在
 * `.item-meta` 渲染 `<Link href="/c/{slug}">` 频道内链——首页/频道/搜索首屏 SSR
 * 全经此函数，若置空会让爬虫拿不到频道内链。slug 是短串，每条仅十来字节，
 * 相对首屏内链收益可接受；其余不用字段仍补空值。
 */
export function toFeedItems(posts: FeedPost[]): FeedPost[] {
  return posts.map((p) => ({
    // ---- 列表实际使用的字段 ----
    id: p.id,
    title: p.title,
    content: preview(p.content),
    image: p.image,
    platform: p.platform,
    price: p.price,
    is_pinned: p.is_pinned,
    published_at: p.published_at,
    channel_prefix: p.channel_prefix,
    channel_color: p.channel_color,
    // 频道名内链 /c/{slug} 需要透传；空 slug 时 Feed 回退为 span
    channel_slug: p.channel_slug || "",
    comment_count: p.comment_count,
    // 排序键必须透传：客户端 mergeFeedItems 靠它把新到的可结算帖插到正确位置
    monetizable: p.monetizable,
    // 失效展示与重复提示需要这四个字段
    expires_at: p.expires_at,
    expiry_confidence: p.expiry_confidence,
    invalid_score: p.invalid_score,
    invalid_reason: p.invalid_reason,
    // ---- 列表不用的字段：补默认值，避免整行数据进 flight ----
    channel_id: 0,
    channel_name: p.channel_name, // 可读频道名，供列表 tooltip 使用
    source_name: "",
    source_url: "",
    author: "",
    coupon: "",
    status: "",
    is_ad: 0,
    hot: 0,
    pv: 0,
    clicks: 0,
    created_at: "",
  }));
}
