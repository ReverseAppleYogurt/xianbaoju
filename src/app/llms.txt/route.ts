import { getChannels, getStats, listPosts } from "@/lib/queries";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { SITE_URL, buildLlmsText } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/** 目录页只列最近 30 条，完整清单交给 /llms-full.txt，避免单文件过大拖慢 AI 抓取 */
const LLMS_LATEST = 30;

export async function GET() {
  const [channels, stats, { items }] = await Promise.all([
    getChannels(),
    getStats(),
    // 广告位是运营内容，不进 AI 引用清单；在 SQL 层过滤，避免先取 30 条再被广告占位。
    // llms*.txt 是批量机读出口，按 cjx8 数据保护口径剔除 cjx8 源帖
    listPosts({
      page: 1,
      pageSize: LLMS_LATEST,
      filters: { ...EMPTY_FILTERS, hideAds: true },
      excludeCjx8: true,
    }),
  ]);

  const text = buildLlmsText(SITE_URL, {
    posts: stats.posts,
    today: stats.today,
    channels,
    // 排序与 listPosts 一致（置顶优先）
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
