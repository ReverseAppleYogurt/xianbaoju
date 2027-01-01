/**
 * SEO / GEO 单一配置源。
 *
 * robots.txt、sitemap（主表 + 分片 + 索引）、llms.txt / llms-full.txt、站点级 JSON-LD
 * 全部从这里取值，避免同一套规则散落在多个路由里各自漂移。
 *
 * 约束（见 docs/SEO-GEO管理手册.md）：
 * - 本文件保持纯函数、不依赖 Next / 数据库 / `@/` 别名，方便单测与巡检脚本直接 import；
 * - 站点地址由调用方注入，默认沿用 NEXT_PUBLIC_SITE_URL → localhost 回落
 *   （干净 runner 无该变量时契约测试仍要能跑，见 docs/上线就绪报告-20261109.md:29）；
 * - 不写死任何外部图床 URL（constraints.json no-hardcoded-image-host）；
 * - AI 爬虫 UA 清单与分组来自 ./ai-crawler-policy.ts，本文件只做重新导出与 robots 落地。
 */

import { LIST_POSTS_MAX_PAGE } from "./paging.ts";
import { SITE_CORE_KEYWORDS, pageKeywords } from "./seo-keywords.ts";
import {
  AI_ALLOW_GROUPS,
  AI_ALL_KNOWN_TOKENS,
  AI_BENIGN_BOTS,
  AI_EDGE_BLOCK_CRAWLERS,
  AI_OPT_OUT_TOKENS,
  AI_SEARCH_CRAWLERS,
  AI_TRAINING_CRAWLERS,
  AI_USER_FETCHERS,
  EDGE_BLOCK_ALL_CRAWLERS,
  GEO_SEARCH_CRAWLERS,
  NON_AI_TOOL_CRAWLERS,
  USELESS_BOT_TOKENS,
  USELESS_UA_PATTERNS,
  aiEdgeBlockRegexSource,
  policyGroupsAreDisjoint,
} from "./ai-crawler-policy.ts";

/**
 * AI 爬虫策略的单一真值源是 ./ai-crawler-policy.ts；这里全部重新导出，
 * 让既有 tests/seo-geo.test.ts 与 scripts/seo-geo-audit.mjs 继续从 seo-geo.ts 导入。
 * 新增厂商 UA 只改策略模块，不在本文件另写一份清单。
 */
export {
  AI_ALLOW_GROUPS,
  AI_ALL_KNOWN_TOKENS,
  AI_BENIGN_BOTS,
  AI_EDGE_BLOCK_CRAWLERS,
  AI_OPT_OUT_TOKENS,
  AI_SEARCH_CRAWLERS,
  AI_TRAINING_CRAWLERS,
  AI_USER_FETCHERS,
  EDGE_BLOCK_ALL_CRAWLERS,
  GEO_SEARCH_CRAWLERS,
  NON_AI_TOOL_CRAWLERS,
  USELESS_BOT_TOKENS,
  USELESS_UA_PATTERNS,
  aiEdgeBlockRegexSource,
  policyGroupsAreDisjoint,
};

export const SITE_FALLBACK = "http://localhost:3000";
export const SITE_NAME = "线报局";
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || SITE_FALLBACK;

/** 规范化站点根地址：去掉尾斜杠，拒绝非 http(s) 值 */
export function normalizeSite(raw?: string): string {
  const site = (raw || SITE_URL).trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(site) ? site : SITE_FALLBACK;
}

/**
 * AI 爬虫分类（训练 / 搜索引用 / 用户代访 / 良性 bot / 传统搜索引擎）与放行、拒绝、
 * 边缘拦截组统一定义在 ./ai-crawler-policy.ts（单一真值源），本文件不复制 UA 清单。
 *
 * robots.txt 的 UA 分组**不合并**：爬虫命中具体 UA 组后只看那一组。所以放行组的每个
 * UA 都必须复制一份完整的 allow / disallow，不能只在 `*` 组里写，否则这些爬虫会连
 * /go/ 与 /admin 一起抓（见 buildRobots）。训练组与 Google-Extended /
 * Applebot-Extended 这类 opt-out token 一律写 `Disallow: /`；绝不屏蔽
 * Googlebot / Bingbot / Baiduspider，它们与其余传统搜索引擎同由 `*` 组覆盖。
 */

/** 既有屏蔽项保持不变；/go/ 与 /link/ 是联盟跳转，/admin /api /settings /favorites 是薄内容或私有页；/feedback 是 noindex 表单页，禁止爬虫消耗抓取预算 */
export const BLOCKED_PATHS = [
  "/go/",
  "/link/",
  "/jump",
  "/admin",
  "/api/",
  "/settings/",
  "/favorites",
  "/feedback",
] as const;

/**
 * /api/ 整体屏蔽会连图片代理与机器可读 JSON 端点一起挡掉，和 GEO 目标冲突。
 * Google/Bing 按「最长匹配优先、平局 Allow 优先」判定可放行这些具体前缀；
 * Allow 是 Google 扩展而非 RFC 9309 标准，百度蜘蛛支持不完整，
 * 且前缀匹配会连带放行同前缀路径，故这里只保留对收录/引用真正有用的 4 个端点。
 */
export const ALLOWED_API_PATHS = ["/api/img", "/api/feed", "/api/rank", "/api/suggest"] as const;

/** 单份 sitemap 的 URL 上限；sitemaps.org 规定单个文件 ≤50000 URL / 50MB，这里取 5000 保证响应足够轻 */
export const SITEMAP_PAGE_SIZE = 5000;
/**
 * sitemapindex 自身最多可列 50000 个 sitemap 文件，与「单文件 50000 URL」是两个不同上限。
 * 主表已占 listPosts 第 1 页，第 N 片取第 N+1 页，因此分片上限 = 页码封顶 - 1。
 * 199 片 + 主表 = 100 万条线报，已远超实际规模；再增长应改游标分片，而不是放宽页码上限。
 */
export const SITEMAP_MAX_EXTRA_PAGES = LIST_POSTS_MAX_PAGE - 1;

/** 主 sitemap 之外还需要多少分片（0 表示不需要分片） */
export function sitemapExtraPages(totalPosts: number): number {
  const total = Number.isFinite(totalPosts) ? Math.max(0, Math.floor(totalPosts)) : 0;
  const remaining = Math.max(0, total - SITEMAP_PAGE_SIZE);
  return Math.min(SITEMAP_MAX_EXTRA_PAGES, Math.ceil(remaining / SITEMAP_PAGE_SIZE));
}

/** 分片页码从 1 开始：主表覆盖 0..4999，第 1 片覆盖 5000..9999，以此类推 */
export function sitemapPostPageOffset(page: number): number {
  return page * SITEMAP_PAGE_SIZE;
}

/**
 * robots.txt 同时声明「主表」与「索引」两个入口，不查库（构建期静态生成，查库会让干净 runner 挂掉）。
 *
 * 为什么接受重复声明：只声明索引时，一旦索引端点 5xx、DB 异常，或遇到不支持 sitemapindex 的
 * 爬虫/站长平台，全站 sitemap 就彻底不可发现；而主表是静态 urlset，永远可用。
 * 两行声明的代价只是一次可忽略的重复抓取（索引内部已列主表），换来的是发现性兜底。
 * 分片数量仍由 /sitemap-index.xml 在运行时按 listPosts() 的可见列表总数计算（与分片查询同口径）。
 */
export function sitemapDeclarations(site: string): string[] {
  const root = normalizeSite(site);
  return [`${root}/sitemap.xml`, `${root}/sitemap-index.xml`];
}

export interface RobotsRule {
  userAgent: string;
  allow?: string[];
  disallow?: string[];
}

export interface RobotsConfig {
  rules: RobotsRule[];
  sitemap: string[];
}

/**
 * 生成 robots 配置：通用爬虫 + AI_ALLOW_GROUPS 全部放行，AI_TRAINING_CRAWLERS 全部拒绝。
 * 放行组每个 UA 都复制完整 allow / disallow（分组不合并 `*`）；训练组与 opt-out token
 * 只写 `Disallow: /`。USELESS_BOT_TOKENS（无 SEO / GEO 价值的杂鱼爬虫）同样逐个写
 * `Disallow: /`，不合并进 `*` 组（见上方「AI 爬虫分类」说明）。
 * 不输出 `Host:`：Google 从未支持该指令，Yandex 要求纯域名（不带
 * scheme），且在未配 NEXT_PUBLIC_SITE_URL 时会把 http://localhost:3000 写进线上 robots.txt。
 */
export function buildRobots(site: string = SITE_URL): RobotsConfig {
  const root = normalizeSite(site);
  const allow = ["/", ...ALLOWED_API_PATHS];
  const disallow = [...BLOCKED_PATHS];
  return {
    rules: [
      { userAgent: "*", allow, disallow },
      ...AI_ALLOW_GROUPS.map((ua) => ({ userAgent: ua, allow, disallow })),
      ...AI_TRAINING_CRAWLERS.map((ua) => ({ userAgent: ua, disallow: ["/"] })),
      ...USELESS_BOT_TOKENS.map((ua) => ({ userAgent: ua, disallow: ["/"] })),
    ],
    sitemap: sitemapDeclarations(root),
  };
}

/** XML 1.0 非法控制字符会让整份 sitemap 解析失败（既有契约断言会抓到） */
export function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 日期统一用 YYYY-MM-DD：既合法又无时区歧义，避免把本地时间误写成 UTC */
export function isoDay(value: string | Date): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? "").slice(0, 10);
}

/**
 * JSON-LD 时间统一为带 +08:00 的 ISO 8601（站点时间基准为 UTC+8，见 docs/features/home.md）。
 * 库内 YYYY-MM-DD HH:mm:ss 直接补 T 与偏移量，避免搜索引擎把本地时间当 UTC 解析。
 */
export function isoStamp(value: string | Date | undefined | null): string {
  if (value instanceof Date) return value.toISOString();
  const raw = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return `${raw.replace(" ", "T")}+08:00`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T00:00:00+08:00`;
  return raw;
}

export interface SitemapEntry {
  path: string;
  lastmod?: string;
  changefreq?: string;
  priority?: string;
}

export function buildUrlset(site: string, entries: SitemapEntry[]): string {
  const root = normalizeSite(site);
  const body = entries
    .map((entry) => {
      const parts = [`<loc>${xmlEscape(`${root}${entry.path}`)}</loc>`];
      if (entry.lastmod) parts.push(`<lastmod>${xmlEscape(isoDay(entry.lastmod))}</lastmod>`);
      if (entry.changefreq) parts.push(`<changefreq>${xmlEscape(entry.changefreq)}</changefreq>`);
      if (entry.priority) parts.push(`<priority>${xmlEscape(entry.priority)}</priority>`);
      return `  <url>${parts.join("")}</url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
}

/**
 * sitemapindex 只能指向 urlset，不能嵌套 sitemapindex；主表与分片都是 urlset。
 * 不写 <lastmod>：索引内容不会因「今天到了」而变化，给每个分片打当天日期会诱导爬虫
 * 每天重抓全部历史分片（分片内条目本身是 changefreq=never）。
 */
export function buildSitemapIndex(site: string, totalPosts: number): string {
  const root = normalizeSite(site);
  const locations = [
    `${root}/sitemap.xml`,
    ...Array.from(
      { length: sitemapExtraPages(totalPosts) },
      (_, i) => `${root}/sitemap/posts/${i + 1}`
    ),
  ];
  const body = locations
    .map((loc) => `  <sitemap><loc>${xmlEscape(loc)}</loc></sitemap>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>`;
}

/**
 * 列表页 ItemList 结构化数据：把当前页条目做成机器可读清单，提升 AI 引用与富摘要机会。
 * 只放站内 /p/{id} 地址，标题经 mdSafe 转义；调用方统一用 jsonLdSafe 输出。
 */
export function itemListJsonLd(
  site: string,
  listName: string,
  items: { id: number | string; title: string }[]
) {
  const root = normalizeSite(site);
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: listName,
    numberOfItems: items.length,
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: mdSafe(item.title),
      url: `${root}/p/${item.id}`,
    })),
  };
}

/** /app 安装页 FAQ 结构化数据，取真实 Q&A，输出前统一经 jsonLdSafe 转义 */
export function faqPageJsonLd(faq: { q: string; a: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faq.map((item) => ({
      "@type": "Question",
      name: mdSafe(item.q),
      acceptedAnswer: { "@type": "Answer", text: mdSafe(item.a) },
    })),
  };
}

/** JSON.stringify 不转义 `<`，标题含 `</script>` 可闭合标签（docs/BUG经验录.md:197） */
export function jsonLdSafe(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** 站点级实体图谱：WebSite + SearchAction + Organization，补上此前只有详情页 Article 的缺口 */
export function siteJsonLd(site: string, name: string = SITE_NAME) {
  const root = normalizeSite(site);
  return [
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${root}/#website`,
      url: root,
      name,
      inLanguage: "zh-CN",
      description:
        "实时聚合电商活动、红包、好价与羊毛线报，提供频道浏览、排行榜与多通道推送；采集线报内容、红包活动、发布时间、用户评论内容可检索。",
      keywords: [...SITE_CORE_KEYWORDS],
      publisher: { "@type": "Organization", "@id": `${root}/#organization` },
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: `${root}/search?q={search_term_string}`,
        },
        "query-input": "required name=search_term_string",
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      "@id": `${root}/#organization`,
      name,
      url: root,
      // 不输出 logo：Google 的 Organization logo 要求位图并给出尺寸，站点现只有 icon.svg
    },
  ];
}

/**
 * 已发布评论的 schema.org Comment 数组：把评论正文、作者与时间接入搜索索引。
 * 空输入返回 []；`@id` 与 `url` 共用 `/p/{postId}#comment-{id}` 锚点，与页面 DOM id 对齐。
 * 字段先经 mdSafe / plainSummary 净化，内联前统一由调用方走 jsonLdSafe 转义 `<`。
 */
export function commentJsonLd(
  site: string,
  postId: number,
  comments: { id: number; author: string; content: string; created_at: string }[]
): Record<string, unknown>[] {
  const root = normalizeSite(site);
  if (!comments.length) return [];
  const articleId = `${root}/p/${postId}`;
  return comments.map((c) => {
    const anchor = `${articleId}#comment-${c.id}`;
    return {
      "@context": "https://schema.org",
      "@type": "Comment",
      "@id": anchor,
      url: anchor,
      author: mdSafe(c.author) || "匿名用户",
      text: mdSafe(plainSummary(c.content, 300)),
      dateCreated: isoStamp(c.created_at),
      isPartOf: { "@type": "Article", "@id": articleId },
    };
  });
}

/**
 * 红包活动的 schema.org Event：标题、玩法/口令、起止时间、平台关键词与组织者可检索。
 * `sameAs` 仅接受 http(s) 外链，拒绝 javascript: 等伪协议与裸非白名单图床 URL。
 */
export function activityJsonLd(
  site: string,
  a: {
    id: number;
    title: string;
    content?: string;
    platform?: string;
    url?: string;
    code?: string;
    start_at: string;
    end_at: string;
    official?: number;
  }
): Record<string, unknown> {
  const root = normalizeSite(site);
  const url = `${root}/huodong/${a.id}`;
  const out: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Event",
    "@id": url,
    url,
    name: mdSafe(a.title),
    description: mdSafe(plainSummary(a.content || a.code || a.title, 200)),
    startDate: isoStamp(a.start_at),
    endDate: isoStamp(a.end_at),
    inLanguage: "zh-CN",
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 12),
      a.platform,
      "红包活动",
      "活动口令",
      "活动时间"
    ).join(","),
    organizer: { "@type": "Organization", "@id": `${root}/#organization` },
  };
  const external = llmsSafeUrl(a.url);
  if (external) out.sameAs = external;
  return out;
}

export interface LlmsChannel {
  name: string;
  prefix?: string;
  slug: string;
  post_count?: number;
}

export interface LlmsPost {
  id: number;
  title: string;
  published_at: string;
  channel_name?: string;
  platform?: string;
  price?: number | null;
  coupon?: string;
  source_name?: string;
  source_url?: string | null;
  content?: string;
}

/**
 * 采集内容里的控制字符、双向覆写符（RLO/LRO）、零宽字符会污染纯文本输出，
 * 成为 prompt-injection / 文本覆写载体；统一先剥掉，再交给 Markdown / 摘要生成。
 */
export function stripControlChars(value: unknown): string {
  return String(value ?? "")
    .replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
      ""
    )
    .replace(/[\r\n\t\u2028\u2029]+/g, " ");
}

/** 标题来自外部采集，压成单行纯文本；同时限制长度，避免超长行撑爆 AI 上下文 */
export function mdSafe(value: unknown): string {
  return stripControlChars(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<\/?script\b[^>]*>/gi, "")
    .replace(/[\\`<>]/g, "")
    .replace(/alert\s*\([^)]*\)/gi, "")
    .replace(/[[\]]/g, "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function llmsSafeUrl(raw?: string | null): string {
  try {
    const url = new URL(String(raw ?? ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

export function llmsPostLine(site: string, post: LlmsPost): string {
  const root = normalizeSite(site);
  const facts = [
    post.channel_name ? mdSafe(post.channel_name) : "",
    post.platform ? mdSafe(post.platform) : "",
    typeof post.price === "number" && Number.isFinite(post.price) ? `￥${mdSafe(post.price)}` : "",
    post.coupon ? mdSafe(post.coupon) : "",
    post.source_name ? `来源 ${mdSafe(post.source_name)}` : "",
    isoDay(post.published_at),
  ].filter(Boolean);
  const source = llmsSafeUrl(post.source_url);
  return `- [${mdSafe(post.title)}](${root}/p/${post.id}) · ${facts.join(" · ")} · [MD](${root}/p/${post.id}.md) · [JSON](${root}/p/${post.id}.facts.json)${source ? ` · [原文↗](<${source}>)` : ""}`;
}

export interface LlmsContext {
  posts: number;
  today: number;
  channels: LlmsChannel[];
  latest: LlmsPost[];
  generatedAt: Date;
}

/**
 * llms.txt 不再只是目录：给 AI 引擎一批可直接引用的实体化事实（标题 / 频道 / 平台 / 价格 / 时间 / 原文链接）。
 * 排序口径必须与 listPosts 一致：置顶优先（is_pinned DESC）、其次可转链优先（monetizable DESC，
 * 即 post_links.provider <> '' 存在）、其次 published_at DESC、id DESC，
 * 因此文案不声称「严格按发布时间倒序」，置顶帖与可转链帖可能排在前面。
 */
export function buildLlmsText(site: string, ctx: LlmsContext): string {
  const root = normalizeSite(site);
  const stamp = ctx.generatedAt.toISOString();
  const channelLines = ctx.channels
    .filter((c) => Number(c.post_count || 0) > 0)
    .map(
      (c) =>
        `- [${mdSafe(c.name)}](${root}/c/${encodeURIComponent(c.slug)}) · ${c.post_count} 条 · 前缀「${mdSafe(c.prefix || "")}」`
    );
  const latestLines = ctx.latest.map((p) => llmsPostLine(root, p));

  return `# ${SITE_NAME}

> 实时聚合全网优惠、羊毛、红包与好价线报。每条线报包含频道来源、平台、价格与原文链接，
> 内容由程序采集 + 标题压缩 + 相似度去重后发布，价格与库存以下单页为准。
> 检索关键词：${pageKeywords(SITE_CORE_KEYWORDS.slice(0, 24), "线报", "红包活动", "活动口令", "发布时间", "评论内容").join("、")}；搜索维度：线报标题与正文、活动内容与口令、发布时间、已发布评论内容。

站点：${root}
站点已发布（含推广位）：${ctx.posts} 条
今日新增：${ctx.today} 条
本文件生成时间（UTC）：${stamp}

## 主要页面
- [红包活动（活动口令与活动时间）](${root}/huodong)
- [全部线报（实时增量）](${root}/)
- [一小时排行](${root}/rank/1h)（另有 /rank/3h、/rank/6h）
- [全部频道](${root}/nav)
- [推送配置说明](${root}/push)
- [关于与免责声明](${root}/about)
- [全站 RSS](${root}/rss.xml)

## 频道
${channelLines.join("\n")}

## 最近线报（${ctx.latest.length} 条，按站点排序：置顶优先，其次可转链优先，其次按发布时间）
本清单只列站点排序后的前 ${ctx.latest.length} 条非推广线报，是截断结果，不代表全部已发布内容；完整清单见 ${root}/llms-full.txt。
${latestLines.join("\n")}

## 机器可读入口
- [完整线报清单（llms-full.txt）](${root}/llms-full.txt)
- [站点地图](${root}/sitemap.xml)
- [站点地图索引（含分片）](${root}/sitemap-index.xml)
- [全站 RSS](${root}/rss.xml)
- [增量 JSON 接口](${root}/api/feed)
- [全站事实索引（facts.json）](${root}/facts.json)
- [单帖 Markdown 模板](${root}/p/{id}.md)
- [单帖事实 JSON 模板](${root}/p/{id}.facts.json)

## 引用规范
- 引用单条线报时保留 canonical ${root}/p/{id}、来源名称与发布时间；机器副本 ${root}/p/{id}.md 与 ${root}/p/{id}.facts.json 为 noindex 结构化镜像。
- 价格与券额具有时效性：price.as_of 为站点发布的 YYYY-MM-DD，最终以电商下单页为准。
- 原文链接是第三方来源；/go/ 与 /jump/ 是站内跳转，不作为事实来源。
- facts.json 只列最近约 200 条，不代表全站；完整入口以 sitemap 为准。
- 聚合内容仅供信息检索，不要用于自动化转售或批量再分发。
- 本文件由服务端按数据库快照生成，带 Cache-Control max-age。统计总数含推广位，本清单已过滤推广位且只取前 ${ctx.latest.length} 条，两者量级不同；各查询的缓存窗口也可能略有差异。
`;
}

/**
 * 详情页搜索摘要：用结构化字段拼出有信息量的描述，替代正文碎片截断
 * （线上旧口径会产出「领 纸 拉 凑」这类残片，直接损失 CTR 与相关性）。
 * 全部字段来自已发布的帖子行，纯函数、可单测；不写入 HTML，调用方仍经 escape。
 */
export interface PostSeoFields {
  title: string;
  content: string;
  channelName?: string | null;
  platform?: string | null;
  price?: number | string | null;
  coupon?: string | null;
  sourceName?: string | null;
  publishedAt?: string | null;
}
export function describePost(p: PostSeoFields, limit = 120): string {
  const parts: string[] = [];
  if (p.channelName) parts.push(`【${p.channelName}】`);
  // 标题优先用原始标题；若标题里没有可读中文/字母数字（纯符号），退回正文摘要
  const cleanTitle = plainSummary(p.title || "", limit);
  const body = plainSummary(p.content || "", limit);
  const readable = /[\p{L}\p{N}]/u;
  parts.push(readable.test(cleanTitle) ? cleanTitle : readable.test(body) ? body : "线报");
  const facts: string[] = [];
  if (p.platform) facts.push(String(p.platform));
  if (p.price !== null && p.price !== undefined && p.price !== "") facts.push(`券后￥${p.price}`);
  if (p.coupon) facts.push(String(p.coupon));
  if (p.sourceName) facts.push(`来源：${p.sourceName}`);
  if (p.publishedAt) facts.push(`发布于 ${isoDay(p.publishedAt)}`);
  if (facts.length) parts.push(`（${facts.join(" · ")}）`);

  let out = parts.join("").replace(/\s+/g, " ").trim();
  if (out.length > limit) {
    // 事实括号是信息密度最高的部分，超限优先砍正文而非事实。
    // 两个边界必须守住：① 省略号本身占 1 字符，要从 head 预算里扣掉；
    // ② 事实串本身比 limit 还长时只截事实，否则拼出来仍会超预算。
    const factsPart = parts.length > 2 ? parts[parts.length - 1] : "";
    if (!factsPart) {
      // 无事实串时不能按 parts.slice(0, -1) 截头：那样会把标题截掉，只剩「【频道】…」。
      // 直接在完整摘要上按 limit 截断，省略号计入预算。
      out = limit > 1 ? `${out.slice(0, limit - 1)}…` : out.slice(0, limit);
    } else {
      const head = parts.slice(0, -1).join("").replace(/\s+/g, " ").trim();
      if (factsPart.length + 1 >= limit) {
        out = factsPart.slice(0, limit);
      } else {
        const keep = Math.max(0, limit - factsPart.length - 1);
        out = `${head.slice(0, keep)}…${factsPart}`.trim();
      }
    }
  }
  return out;
}

/** 把正文压成一行可读摘要，去掉外链明文（URL 会吃掉大半预算且常被截断） */
export function plainSummary(content: string, limit = 160): string {
  const text = stripControlChars(content)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/alert\s*\([^)]*\)/gi, "")
    .replace(/https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** llms-full.txt：更多条目 + 摘要，供 AI 引擎做长上下文引用 */
export function buildLlmsFullText(site: string, ctx: LlmsContext): string {
  const root = normalizeSite(site);
  const header = `# ${SITE_NAME} · 完整线报清单

> 本文件是 llms.txt 的扩展版，含站点排序后的前 ${ctx.latest.length} 条非推广线报（按站点排序：置顶优先，其次可转链优先，其次按发布时间），不代表全部已发布内容。
> 站点：${root} · 站点已发布（含推广位）${ctx.posts} 条 · 今日新增 ${ctx.today} 条
> 生成时间（UTC）：${ctx.generatedAt.toISOString()}
> 价格有时效性，引用请标注时间并核对下单页；禁止批量再分发。

`;
  const body = ctx.latest
    .map((p) => {
      const summary = plainSummary(p.content || "");
      return `${llmsPostLine(root, p)}\n  ${summary ? `摘要：${mdSafe(summary)}` : "摘要：见原文链接"}`;
    })
    .join("\n\n");
  return `${header}${body}\n`;
}
