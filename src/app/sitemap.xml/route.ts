import { getChannels, listPosts } from "@/lib/queries";
import { SITEMAP_PAGE_SIZE, SITE_URL, buildUrlset, isoDay, type SitemapEntry } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

export async function GET() {
  // 主表覆盖最新 5000 条；更早的线报由 /sitemap-index.xml 指向的分片承载，
  // 避免库增长后大量详情页掉出索引（原先硬上限 5000 是隐形天花板）。
  const [channels, { items }] = await Promise.all([
    getChannels(),
    listPosts({ page: 1, pageSize: SITEMAP_PAGE_SIZE }),
  ]);

  // 同一天内保持稳定：此前用请求时间的完整 ISO 串，每次抓取 lastmod 都变，
  // 会让搜索引擎误判整站频繁更新。
  const today = isoDay(new Date());
  // 空频道不进 sitemap：post_count 为 0 的频道没有已发布内容，会拉低质量分
  const visibleChannels = channels.filter((c) => Number(c.post_count || 0) > 0);

  const staticPages: SitemapEntry[] = [
    { path: "/", priority: "1.0", changefreq: "hourly", lastmod: today },
    { path: "/rank/1h", priority: "0.8", changefreq: "hourly", lastmod: today },
    { path: "/rank/3h", priority: "0.8", changefreq: "hourly", lastmod: today },
    { path: "/rank/6h", priority: "0.8", changefreq: "hourly", lastmod: today },
    { path: "/huodong", priority: "0.8", changefreq: "daily", lastmod: today },
    { path: "/nav", priority: "0.6", changefreq: "weekly", lastmod: today },
    { path: "/push", priority: "0.6", changefreq: "monthly", lastmod: today },
    { path: "/app", priority: "0.5", changefreq: "monthly", lastmod: today },
    { path: "/friend", priority: "0.3", changefreq: "monthly", lastmod: today },
    { path: "/about", priority: "0.4", changefreq: "monthly", lastmod: today },
    { path: "/about/privacy", priority: "0.3", changefreq: "monthly", lastmod: today },
    { path: "/about/terms", priority: "0.3", changefreq: "monthly", lastmod: today },
  ];

  const entries: SitemapEntry[] = [
    ...staticPages,
    ...visibleChannels.map((c) => ({
      path: `/c/${c.slug}`,
      priority: "0.7",
      changefreq: "hourly",
      lastmod: today,
    })),
    ...items.map((p) => ({
      path: `/p/${p.id}`,
      priority: "0.6",
      changefreq: "never",
      // 只用日期，不带时区后缀：本地时间串直接拼 T 会被当成 UTC，造成 8 小时偏差
      lastmod: isoDay(p.published_at),
    })),
  ];

  return new Response(buildUrlset(SITE_URL, entries), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
