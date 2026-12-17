import { listPosts } from "@/lib/queries";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { absoluteJumpLinks, escapeXml, renderContent } from "@/lib/html";
import { plainSummary } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "http://localhost:3000";

/**
 * 全站 RSS（阅读器渠道获客）：
 * - 100 条（原来 50 条，阅读器里翻得更远，长尾帖也有机会被读到）；
 * - content:encoded 输出完整正文（原来只有 200 字摘要，阅读器里必须跳站才能读，跳失率高）；
 * - 有首图时输出 enclosure（部分阅读器据此展示缩略图，提高点击）；
 * - 加 Cache-Control：阅读器与中间代理可缓存 5 分钟，降低抓取放大。
 * 正文与标题一律 escapeXml（不用 CDATA，避免内容里的 ]]> 破坏 XML）。
 */
export async function GET() {
  // 广告帖不进 RSS：走 listPosts 的 hideAds SQL 过滤，total 与输出条数同一口径
  const { items } = await listPosts({
    page: 1,
    pageSize: 100,
    filters: { ...EMPTY_FILTERS, hideAds: true },
  });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>线报局</title>
    <link>${escapeXml(SITE)}</link>
    <description>全网线报，一局掌握。实时线报流。</description>
    <language>zh-CN</language>
    <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>
    <ttl>5</ttl>
${items
  .map((p) => {
    const url = `${SITE}/p/${p.id}`;
    // 相对图片地址补全为绝对地址，否则第三方阅读器无法加载
    const image = p.image ? new URL(p.image, SITE).toString() : "";
    const enclosure = image
      ? `\n      <enclosure url="${escapeXml(image)}" type="image/jpeg" />`
      : "";
    return `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${escapeXml(url)}</link>
      <guid isPermaLink="false">${escapeXml(url)}</guid>
      <category>${escapeXml(p.channel_name)}</category>
      ${p.author ? `<author>${escapeXml(p.author)}</author>` : ""}
      <pubDate>${escapeXml(new Date(p.published_at.replace(" ", "T")).toUTCString())}</pubDate>
      <description>${escapeXml(plainSummary(p.content, 200))}</description>
      <content:encoded>${escapeXml(absoluteJumpLinks(renderContent(p.content, p.id), SITE))}</content:encoded>${enclosure}
    </item>`;
  })
  .join("\n")}
  </channel>
</rss>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
