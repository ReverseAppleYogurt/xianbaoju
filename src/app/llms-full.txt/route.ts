import { getChannels, getStats, listPosts } from "@/lib/queries";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { SITE_URL, buildLlmsFullText } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/** 扩展清单给 AI 引擎更长的可引用上下文；上限 200 条，按站点排序（置顶优先） */
const LLMS_FULL_LATEST = 200;

export async function GET() {
  const [channels, stats, { items }] = await Promise.all([
    getChannels(),
    getStats(),
    // 广告位不进 AI 引用清单：在 SQL 层过滤，避免广告占掉 200 条配额。
    // llms*.txt 是批量机读出口，按 cjx8 数据保护口径剔除 cjx8 源帖
    listPosts({
      page: 1,
      pageSize: LLMS_FULL_LATEST,
      filters: { ...EMPTY_FILTERS, hideAds: true },
      excludeCjx8: true,
    }),
  ]);

  const text = buildLlmsFullText(SITE_URL, {
    posts: stats.posts,
    today: stats.today,
    channels,
    latest: items,
    generatedAt: new Date(),
  });

  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=600, stale-while-revalidate=600",
    },
  });
}
