import { listPosts } from "@/lib/queries";
import { SITE_URL, buildSitemapIndex } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/**
 * sitemap 索引：分页数量按站点列表口径算（与分片查询同一套可见性过滤），robots.txt 保持静态、不需要查库。
 * 只指向 urlset（主表 + 分片），不嵌套别的 sitemapindex；不写 lastmod 以免诱导每日重抓。
 */
export async function GET() {
  // listPosts 的 total 已套用高置信过期 + 自动失效评分过滤；裸 published 计数会为不可见内容多生成分片。
  // 推广位仍计入 total，但推广位不进 urlset，最多多出空分片，不会漏 URL。
  const { total } = await listPosts({ page: 1, pageSize: 1 });
  const xml = buildSitemapIndex(SITE_URL, total);
  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
