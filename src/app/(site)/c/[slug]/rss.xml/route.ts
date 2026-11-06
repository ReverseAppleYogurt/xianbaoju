import { getChannelBySlug, listPosts } from "@/lib/queries";
import { escapeHtml } from "@/lib/html";

export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const channel = await getChannelBySlug(slug);
  if (!channel) return new Response("channel not found", { status: 404 });

  const { items } = await listPosts({ slug, pageSize: 30 });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeHtml(channel.name)}线报 - 线报局</title>
    <link>${SITE}/c/${channel.slug}</link>
    <description>${escapeHtml(channel.description || `${channel.name}频道的实时线报`)}</description>
    <language>zh-CN</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items
  .map(
    (p) => `    <item>
      <title>${escapeHtml(p.title)}</title>
      <link>${SITE}/p/${p.id}</link>
      <guid isPermaLink="false">${SITE}/p/${p.id}</guid>
      <pubDate>${new Date(p.published_at.replace(" ", "T")).toUTCString()}</pubDate>
      <description>${escapeHtml(p.content.slice(0, 200))}</description>
    </item>`
  )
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
