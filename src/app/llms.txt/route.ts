import { getChannels, getStats, listPosts } from "@/lib/queries";
import { SITE_URL, buildLlmsText } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/** 目录页只列最近 30 条，完整清单交给 /llms-full.txt，避免单文件过大拖慢 AI 抓取 */
const LLMS_LATEST = 30;

export async function GET() {
  const [channels, stats, { items }] = await Promise.all([
    getChannels(),
    getStats(),
    listPosts({ page: 1, pageSize: LLMS_LATEST }),
  ]);

  const text = buildLlmsText(SITE_URL, {
    posts: stats.posts,
    today: stats.today,
    channels,
    // 广告位是运营内容，不进 AI 引用清单；排序与 listPosts 一致（置顶优先）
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
