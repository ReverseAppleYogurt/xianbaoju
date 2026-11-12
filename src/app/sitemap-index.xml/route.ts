import { getStats } from "@/lib/queries";
import { SITE_URL, buildSitemapIndex } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/**
 * sitemap 索引：分页数量在运行时按已发布条数算，robots.txt 保持静态、不需要查库。
 * 只指向 urlset（主表 + 分片），不嵌套别的 sitemapindex；不写 lastmod 以免诱导每日重抓。
 */
export async function GET() {
  const stats = await getStats();
  const xml = buildSitemapIndex(SITE_URL, stats.posts);
  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
