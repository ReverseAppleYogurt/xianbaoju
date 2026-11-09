import { listPosts } from "@/lib/queries";
import { escapeXml } from "@/lib/html";

export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export async function GET() {
  const { items } = await listPosts({ page: 1, pageSize: 50 });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>线报局</title>
    <link>${escapeXml(SITE)}</link>
    <description>全网线报，一局掌握。实时线报流。</description>
    <language>zh-CN</language>
    <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>
${items
  .map(
    (p) => `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${escapeXml(`${SITE}/p/${p.id}`)}</link>
      <guid isPermaLink="false">${escapeXml(`${SITE}/p/${p.id}`)}</guid>
      <category>${escapeXml(p.channel_name)}</category>
      <pubDate>${escapeXml(new Date(p.published_at.replace(" ", "T")).toUTCString())}</pubDate>
      <description>${escapeXml(p.content.slice(0, 200))}</description>
    </item>`
  )
  .join("\n")}
  </channel>
</rss>`;

  return new Response(xml, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
}
