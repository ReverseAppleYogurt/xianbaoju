import { listPosts as queryPosts } from "@/lib/queries";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { SITE_URL, buildSitemapIndex } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/**
 * sitemap 统一入口：推广位不进 sitemap，total 与分片查询都在 SQL 层排除广告（与主表/分片同口径），
 * 避免广告计入 total 后多声明空分片。
 */
function listPosts(opts: { page: number; pageSize: number }) {
  return queryPosts({ ...opts, filters: { ...EMPTY_FILTERS, hideAds: true } });
}

/**
 * sitemap 索引：分页数量按站点列表口径算（与分片查询同一套可见性过滤），robots.txt 保持静态、不需要查库。
 * 只指向 urlset（主表 + 分片），不嵌套别的 sitemapindex；不写 lastmod 以免诱导每日重抓。
 */
export async function GET() {
  // listPosts 的 total 已套用高置信过期 + 自动失效评分 + 隐藏推广位过滤；裸 published 计数会为不可见内容多生成分片。
  const { total } = await listPosts({ page: 1, pageSize: 1 });
  const xml = buildSitemapIndex(SITE_URL, total);
  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
    },
  });
}
