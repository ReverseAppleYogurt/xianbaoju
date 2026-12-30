import { getChannels, getLiveActivitiesForSeo, listPosts } from "@/lib/queries";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { SITEMAP_PAGE_SIZE, SITE_URL, buildUrlset, isoDay, type SitemapEntry } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

export async function GET() {
  // 主表覆盖最新 5000 条；更早的线报由 /sitemap-index.xml 指向的分片承载，
  // 避免库增长后大量详情页掉出索引（原先硬上限 5000 是隐形天花板）。
  const [channels, { items }] = await Promise.all([
    getChannels(),
    // 推广位不进 sitemap：走 hideAds SQL 过滤，避免广告占掉 5000 条配额（SEO 审计 M1）
    listPosts({
      page: 1,
      pageSize: SITEMAP_PAGE_SIZE,
      filters: { ...EMPTY_FILTERS, hideAds: true },
    }),
  ]);

  // 静态页与频道页不写 lastmod：此前用请求时间/当天日期会让搜索引擎误判整站每天更新，
  // 且索引里也不再给分片打当天日期（见 buildSitemapIndex）。
  // 空频道不进 sitemap：post_count 为 0 的频道没有已发布内容，会拉低质量分。
  const visibleChannels = channels.filter((c) => Number(c.post_count || 0) > 0);

  const staticPages: SitemapEntry[] = [
    { path: "/", priority: "1.0", changefreq: "hourly" },
    { path: "/rank/1h", priority: "0.8", changefreq: "hourly" },
    { path: "/rank/3h", priority: "0.8", changefreq: "hourly" },
    { path: "/rank/6h", priority: "0.8", changefreq: "hourly" },
    { path: "/huodong", priority: "0.8", changefreq: "daily" },
    { path: "/nav", priority: "0.6", changefreq: "weekly" },
    { path: "/push", priority: "0.6", changefreq: "monthly" },
    { path: "/subscribe", priority: "0.5", changefreq: "monthly" },
    { path: "/app", priority: "0.5", changefreq: "monthly" },
    { path: "/friend", priority: "0.3", changefreq: "monthly" },
    { path: "/about", priority: "0.4", changefreq: "monthly" },
    { path: "/about/privacy", priority: "0.3", changefreq: "monthly" },
    { path: "/about/terms", priority: "0.3", changefreq: "monthly" },
    { path: "/deal-rank", priority: "0.7", changefreq: "daily" },
    { path: "/low-price", priority: "0.7", changefreq: "daily" },
    { path: "/help", priority: "0.5", changefreq: "monthly" },
    { path: "/?category=food", priority: "0.7", changefreq: "hourly" },
    { path: "/?category=baby", priority: "0.7", changefreq: "hourly" },
    { path: "/?category=appliance", priority: "0.7", changefreq: "hourly" },
    { path: "/?category=digital", priority: "0.7", changefreq: "hourly" },
    { path: "/?category=home", priority: "0.7", changefreq: "hourly" },
    { path: "/?category=beauty", priority: "0.7", changefreq: "hourly" },
  ];

  const liveActivities = await getLiveActivitiesForSeo();

  const entries: SitemapEntry[] = [
    ...staticPages,
    ...liveActivities.map((a) => ({
      path: `/huodong/${a.id}`,
      lastmod: isoDay(a.start_at),
      changefreq: "daily",
      priority: "0.7",
    })),
    ...visibleChannels.map((c) => ({
      path: `/c/${encodeURIComponent(c.slug)}`,
      priority: "0.7",
      changefreq: "hourly",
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
