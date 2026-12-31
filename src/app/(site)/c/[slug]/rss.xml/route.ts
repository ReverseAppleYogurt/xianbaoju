import { getChannelBySlug, listPosts } from "@/lib/queries";
import { channelRssFeedOptions } from "@/lib/post-filters";
import { escapeXml } from "@/lib/html";
import { normalizeSite, plainSummary } from "@/lib/seo-geo";
import { parseStamp } from "@/lib/format";

export const dynamic = "force-dynamic";

const SITE = normalizeSite(process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000");

/** 站点时区裸时间戳 -> RFC 822 pubDate（显式 GMT，与 published_at 指向同一时刻） */
export function channelRssPubDate(publishedAt: string, fallback: Date = new Date()): string {
  const d = parseStamp(publishedAt);
  return (Number.isFinite(d.getTime()) ? d : fallback).toUTCString();
}

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const channel = await getChannelBySlug(slug);
  if (!channel) return new Response("channel not found", { status: 404 });

  // cjx8 数据保护：频道 RSS 也是批量机读出口，不把 cjx8 官方接口源帖再出口
  const { items } = await listPosts({ ...channelRssFeedOptions(slug), excludeCjx8: true });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(channel.name)}线报 - 线报局</title>
    <link>${escapeXml(`${SITE}/c/${channel.slug}`)}</link>
    <description>${escapeXml(channel.description || `${channel.name}频道的实时线报`)}</description>
    <language>zh-CN</language>
    <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>
${items
  .map(
    (p) => `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${escapeXml(`${SITE}/p/${p.id}`)}</link>
      <guid isPermaLink="false">${escapeXml(`${SITE}/p/${p.id}`)}</guid>
      <pubDate>${escapeXml(channelRssPubDate(p.published_at))}</pubDate>
      <description>${escapeXml(plainSummary(p.content, 200))}</description>
    </item>`
  )
  .join("\n")}
  </channel>
</rss>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
    },
  });
}
