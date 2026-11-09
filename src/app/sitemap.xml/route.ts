import { getChannels, listPosts } from "@/lib/queries";
import { escapeXml } from "@/lib/html";

export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export async function GET() {
  // 库已过 2000 条，只收前 500 条会让大部分详情页进不了索引（单文件 sitemap 上限是 5 万条）
  const [channels, { items }] = await Promise.all([
    getChannels(),
    listPosts({ page: 1, pageSize: 5000 }),
  ]);

  // 静态页内容随构建变化，用请求时间作为 lastmod
  const now = new Date().toISOString();
  // 空频道不进 sitemap：post_count 为 0 的频道没有已发布内容，会拉低质量分
  const visibleChannels = channels.filter((c) => Number(c.post_count || 0) > 0);

  const urls = [
    { loc: "/", priority: "1.0", lastmod: now },
    { loc: "/rank/1h", priority: "0.8", lastmod: now },
    { loc: "/rank/3h", priority: "0.8", lastmod: now },
    { loc: "/rank/6h", priority: "0.8", lastmod: now },
    { loc: "/huodong", priority: "0.8", lastmod: now },
    { loc: "/nav", priority: "0.6", lastmod: now },
    { loc: "/push", priority: "0.6", lastmod: now },
    { loc: "/app", priority: "0.5", lastmod: now },
    { loc: "/friend", priority: "0.3", lastmod: now },
    { loc: "/about", priority: "0.4", lastmod: now },
    { loc: "/about/privacy", priority: "0.3", lastmod: now },
    { loc: "/about/terms", priority: "0.3", lastmod: now },
    ...visibleChannels.map((c) => ({ loc: `/c/${c.slug}`, priority: "0.7", lastmod: now })),
    ...items.map((p) => ({
      loc: `/p/${p.id}`,
      priority: "0.6",
      lastmod: p.published_at.replace(" ", "T"),
    })),
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) =>
      `  <url><loc>${escapeXml(`${SITE}${u.loc}`)}</loc>${
        "lastmod" in u && u.lastmod ? `<lastmod>${escapeXml(u.lastmod)}</lastmod>` : ""
      }<priority>${escapeXml(u.priority)}</priority></url>`
  )
  .join("\n")}
</urlset>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
