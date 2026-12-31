import { NextResponse } from "next/server";
import { buildPostFacts, postFactsIndexEntry } from "@/lib/post-facts";
import { EMPTY_FILTERS } from "@/lib/post-filters";
import { listPosts } from "@/lib/queries";
import { SITE_URL, jsonLdSafe } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FACTS_LIMIT = 200;

/** 全站事实索引：只列最近 200 条非推广帖，完整清单仍以 sitemap 为准 */
export async function GET() {
  const { items, total } = await listPosts({
    page: 1,
    pageSize: FACTS_LIMIT,
    filters: { ...EMPTY_FILTERS, hideAds: true },
    // cjx8 数据保护：facts.json 是批量机读出口，不把 cjx8 官方接口源帖再出口
    excludeCjx8: true,
  });
  const readable = items.filter((post) => Number(post.is_ad) !== 1);
  const payload = {
    schema_version: "1.0",
    generated_at: new Date().toISOString(),
    count: readable.length,
    total_published: total,
    truncated: total > readable.length,
    items: readable.map((post) => postFactsIndexEntry(buildPostFacts(post, SITE_URL))),
  };
  return new NextResponse(jsonLdSafe(payload), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
