import { getChannels, getStats, listPosts } from "@/lib/queries";
import { SITE_URL, buildLlmsFullText } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/** 扩展清单给 AI 引擎更长的可引用上下文；上限 200 条，按站点排序（置顶优先） */
const LLMS_FULL_LATEST = 200;

export async function GET() {
  const [channels, stats, { items }] = await Promise.all([
    getChannels(),
    getStats(),
    listPosts({ page: 1, pageSize: LLMS_FULL_LATEST }),
  ]);

  const text = buildLlmsFullText(SITE_URL, {
    posts: stats.posts,
    today: stats.today,
    channels,
    latest: items.filter((p) => Number(p.is_ad) !== 1),
    generatedAt: new Date(),
  });

  return new Response(text, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=600",
    },
  });
}
