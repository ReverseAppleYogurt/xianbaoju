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
 * - 不写死任何外部图床 URL（constraints.json no-hardcoded-image-host）。
 */

export const SITE_FALLBACK = "http://localhost:3000";
export const SITE_NAME = "线报局";
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || SITE_FALLBACK;

/** 规范化站点根地址：去掉尾斜杠，拒绝非 http(s) 值 */
export function normalizeSite(raw?: string): string {
  const site = (raw || SITE_URL).trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(site) ? site : SITE_FALLBACK;
}

/**
 * 允许抓取的「搜索 / 引用型」AI 爬虫：它们会带来 AI 搜索曝光与回链，是 GEO 的目标入口。
 * 显式列出而不是只靠 `User-agent: *`，便于日后按 UA 做灰度、限速与效果归因。
 */
export const AI_SEARCH_CRAWLERS = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-Web",
  "PerplexityBot",
  "Google-Extended",
  "Applebot-Extended",
] as const;

/**
 * 拒绝抓取的「训练 / 批量再分发型」爬虫：本站内容来自聚合采集，
 * 批量训练抓取既不带来引用回链，又有版权与抓取预算风险（llms.txt 已声明禁止批量再分发）。
 */
export const AI_TRAINING_CRAWLERS = [
  "CCBot",
  "Bytespider",
  "meta-externalagent",
  "Amazonbot",
  "YouBot",
  "cohere-ai",
  "anthropic-ai",
] as const;

/** 既有屏蔽项保持不变；/go/ 是联盟跳转，/admin /api /settings /favorites 是薄内容或私有页 */
export const BLOCKED_PATHS = ["/go/", "/admin", "/api/", "/settings/", "/favorites"] as const;

/**
 * /api/ 整体屏蔽会连图片代理与机器可读 JSON 端点一起挡掉，和 GEO 目标冲突。
 * robots.txt 按「最长匹配优先」判定，Allow 这些具体前缀即可放行，其余 /api/ 仍屏蔽。
 */
export const ALLOWED_API_PATHS = ["/api/img", "/api/feed", "/api/rank", "/api/suggest"] as const;

/** 单份 sitemap 的 URL 上限；规范是 5 万条 / 50MB，这里取 5000 保证单份响应足够轻 */
export const SITEMAP_PAGE_SIZE = 5000;
/** 主表已覆盖前 5000 条，最多再补 9 片，合计 50000 条，正好是规范上限 */
export const SITEMAP_MAX_EXTRA_PAGES = 9;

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
 * robots.txt 只声明两个固定入口，不查库（robots 在构建期静态生成，查库会让干净 runner 挂掉）。
 * 分片数量由 /sitemap-index.xml 在运行时按 getStats().posts 计算。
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
  host: string;
}

/** 生成 robots 配置：通用爬虫 + AI 搜索爬虫放行，训练型爬虫拒绝 */
export function buildRobots(site: string = SITE_URL): RobotsConfig {
  const root = normalizeSite(site);
  const allow = ["/", ...ALLOWED_API_PATHS];
  const disallow = [...BLOCKED_PATHS];
  return {
    rules: [
      { userAgent: "*", allow, disallow },
      ...AI_SEARCH_CRAWLERS.map((userAgent) => ({ userAgent, allow, disallow })),
      ...AI_TRAINING_CRAWLERS.map((userAgent) => ({ userAgent, disallow: ["/"] })),
    ],
    sitemap: sitemapDeclarations(root),
    host: root,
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

/** sitemapindex 只能指向 urlset，不能嵌套 sitemapindex；主表与分片都是 urlset */
export function buildSitemapIndex(site: string, totalPosts: number, today: string | Date): string {
  const root = normalizeSite(site);
  const lastmod = isoDay(today);
  const locations = [
    `${root}/sitemap.xml`,
    ...Array.from(
      { length: sitemapExtraPages(totalPosts) },
      (_, i) => `${root}/sitemap/posts/${i + 1}`
    ),
  ];
  const body = locations
    .map(
      (loc) =>
        `  <sitemap><loc>${xmlEscape(loc)}</loc><lastmod>${xmlEscape(lastmod)}</lastmod></sitemap>`
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>`;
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
      description: "实时聚合电商活动、红包、好价与羊毛线报，提供频道浏览、排行榜与多通道推送。",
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
      logo: { "@type": "ImageObject", url: `${root}/icon.svg` },
    },
  ];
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
  content?: string;
}

/** 标题来自外部采集，含 `[` / 换行会破坏 Markdown 链接，先压成单行纯文本 */
export function mdSafe(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[[\]]/g, "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();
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
  return `- [${mdSafe(post.title)}](${root}/p/${post.id}) · ${facts.join(" · ")}`;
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

站点：${root}
已发布线报：${ctx.posts} 条
今日新增：${ctx.today} 条
本文件生成时间（UTC）：${stamp}

## 主要页面
- [全部线报（实时增量）](${root}/)
- [一小时排行](${root}/rank/1h)（另有 /rank/3h、/rank/6h）
- [全部频道](${root}/nav)
- [推送配置说明](${root}/push)
- [关于与免责声明](${root}/about)
- [全站 RSS](${root}/rss.xml)

## 频道
${channelLines.join("\n")}

## 最新线报（最近 ${ctx.latest.length} 条，按发布时间倒序）
${latestLines.join("\n")}

## 机器可读入口
- [完整线报清单（llms-full.txt）](${root}/llms-full.txt)
- [站点地图](${root}/sitemap.xml)
- [站点地图索引（含分片）](${root}/sitemap-index.xml)
- [全站 RSS](${root}/rss.xml)
- [增量 JSON 接口](${root}/api/feed)

## 引用规范
- 引用单条线报时保留原文链接 ${root}/p/{id}、来源名称与发布时间（上表每行末列）。
- 价格与券额具有时效性：请标注抓取时间，并以电商下单页为准，不要把本站价格当作报价依据。
- 聚合内容仅供信息检索，不要用于自动化转售或批量再分发。
- 本文件由服务端按数据库实时生成，可用 Cache-Control 的 max-age 判断新鲜度。
`;
}

/** 把正文压成一行可读摘要，去掉外链明文（URL 会吃掉大半预算且常被截断） */
export function plainSummary(content: string, limit = 160): string {
  const text = String(content || "")
    .replace(/https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** llms-full.txt：更多条目 + 摘要，供 AI 引擎做长上下文引用 */
export function buildLlmsFullText(site: string, ctx: LlmsContext): string {
  const root = normalizeSite(site);
  const header = `# ${SITE_NAME} · 完整线报清单

> 本文件是 llms.txt 的扩展版，含最近 ${ctx.latest.length} 条线报的标题与摘要。
> 站点：${root} · 已发布 ${ctx.posts} 条 · 今日新增 ${ctx.today} 条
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
