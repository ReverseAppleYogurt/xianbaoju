import { listPosts } from "@/lib/queries";
import {
  SITEMAP_MAX_EXTRA_PAGES,
  SITEMAP_PAGE_SIZE,
  SITE_URL,
  buildUrlset,
  isoDay,
} from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

function parsePage(raw: string): number | null {
  if (!/^[1-9]\d{0,2}$/.test(raw)) return null;
  const page = Number(raw);
  return page >= 1 && page <= SITEMAP_MAX_EXTRA_PAGES ? page : null;
}

/** 第 1 片对应主表之后的 5000 条（listPosts 的第 2 页），以此类推 */
export async function GET(_req: Request, ctx: { params: Promise<{ page: string }> }) {
  const { page: raw } = await ctx.params;
  const page = parsePage(raw);
  if (!page) {
    return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const { items } = await listPosts({ page: page + 1, pageSize: SITEMAP_PAGE_SIZE });

  const xml = buildUrlset(
    SITE_URL,
    // 与主表同口径：推广位不进 sitemap（SEO 审计 M1）
    items
      .filter((p) => !p.is_ad)
      .map((p) => ({
        path: `/p/${p.id}`,
        priority: "0.6",
        changefreq: "never",
        lastmod: isoDay(p.published_at),
      }))
  );
  // 已被索引声明但内容为空的分片必须返回 200 + 空 urlset：
  // 返回 404（且非 XML）会让 Search Console 直接报 sitemap 读取失败。
  // getStats() 与 listPosts() 的 JOIN 口径差可能让末片为空，这里兜住。
  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=600",
    },
  });
}
