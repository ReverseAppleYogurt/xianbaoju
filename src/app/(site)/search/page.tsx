import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { headers } from "next/headers";
import Feed from "@/components/feed";
import FilterBar from "@/components/filter-bar";
import Pagination from "@/components/pagination";
import TbMaterialPicks from "@/components/tb-material-picks";
import { dateOnly } from "@/lib/format";
import { plainSummary } from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { getPlatforms, listPosts, PAGE_SIZE, searchCommentsAndActivities } from "@/lib/queries";
import { hasPostFilters, parsePostFilters, postFilterQuery } from "@/lib/post-filters";
import { materialSlotForCategory } from "@/lib/tb-material-keyword";
import type { ListingSearchParams } from "@/lib/listing-seo";
import { toFeedItems } from "@/lib/feed-items";
import { clientIpFromHeaders } from "@/lib/client-ip";
import { recordSearchQuery } from "@/lib/suggest";

export const dynamic = "force-dynamic";

type SearchParams = ListingSearchParams;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<Metadata> {
  const sp = await searchParams;
  const rawQ = Array.isArray(sp.q) ? sp.q[0] : sp.q;
  // 口径与 queries.listPosts / searchCommentsAndActivities 的 q 截断（trim + 前 40 字）一致：
  // metadata、H1、listPosts、评论/活动检索与 recordSearchQuery 共用同一个 q。
  const q = (rawQ ?? "").trim().slice(0, 40);
  return {
    title: q ? `搜索「${q}」` : "搜索",
    description: q
      ? `线报局中关于「${q}」的最新线报。同时检索线报正文、活动内容与用户评论。`
      : "搜索全站线报。同时检索线报正文、活动内容与用户评论",
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 16),
      q || undefined,
      "搜索线报",
      "优惠搜索",
      "评论搜索",
      "活动搜索"
    ),
    robots: { index: false, follow: true },
  };
}

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const sp = await searchParams;
  const rawQ = Array.isArray(sp.q) ? sp.q[0] : sp.q;
  // 与 generateMetadata 同口径：trim + 截断前 40 字，避免 >40 字时线报有结果而评论/活动恒空
  const q = (rawQ ?? "").trim().slice(0, 40);
  const rawPage = Array.isArray(sp.page) ? sp.page[0] : sp.page;
  const page = Math.max(1, Math.floor(Number(rawPage || "1")) || 1);
  const filters = parsePostFilters({
    category: sp.category,
    platform: sp.platform,
    minPrice: sp.minPrice,
    maxPrice: sp.maxPrice,
    dateFrom: sp.dateFrom,
    dateTo: sp.dateTo,
    coupon: sp.coupon,
    hideAds: sp.hideAds,
    showExpired: sp.showExpired,
    hideDuplicates: sp.hideDuplicates,
    sort: sp.sort,
  });
  // 没搜索词也没筛选条件时保持原来的空态，避免把 /search 变成第二个首页
  const showResults = q !== "" || hasPostFilters(filters);
  // 搜索页只在合法品类筛选下挂载物料位：只用白名单品类固定词，搜索词 q 绝不传给物料接口。
  const materialSlot = materialSlotForCategory(filters.category);

  const [result, platforms, extra] = await Promise.all([
    showResults
      ? listPosts({ q, page, filters, includeExpired: filters.showExpired })
      : Promise.resolve({ items: [], total: 0, pages: 1, page: 1 }),
    getPlatforms(),
    q ? searchCommentsAndActivities(q) : Promise.resolve(searchCommentsAndActivities("")),
  ]);
  const { items, total, pages, page: effectivePage } = result;

  // 只统计首页的搜索词（翻页不算新搜索），且不阻塞渲染
  if (q && page === 1) {
    void recordSearchQuery(q, clientIpFromHeaders(await headers())).catch(() => {});
  }

  return (
    <>
      <h1 className="sr-only">{q ? `搜索「${q}」` : "搜索线报"}</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        {q ? `搜索「${q}」` : "搜索线报"}
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {showResults ? `共 ${total} 条结果` : "输入关键词，或直接用下方条件筛选"}
        </span>
      </div>

      <FilterBar base="/search" q={q} filters={filters} platforms={platforms} total={total} />

      {materialSlot ? (
        // 外部物料接口走 Suspense 流式补充，慢请求不阻塞搜索结果主内容
        <Suspense fallback={null}>
          <TbMaterialPicks
            keyword={materialSlot.keyword}
            category={materialSlot.category}
            hideAds={Boolean(filters.hideAds)}
            limit={8}
            rotationKey={`search:${effectivePage}`}
          />
        </Suspense>
      ) : null}

      <Feed
        key={`search|${q}|${effectivePage}|${postFilterQuery(filters)}`}
        items={toFeedItems(items)}
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        keyword={q || "empty"}
        hideDuplicates={filters.hideDuplicates}
      />

      {total > 0 && (
        <Pagination
          page={effectivePage}
          pages={pages}
          base={`/search${postFilterQuery(filters, q)}`}
        />
      )}

      {extra.activities.length > 0 || extra.comments.length > 0 ? (
        <section className="panel" style={{ padding: "16px 18px", marginTop: 14 }}>
          <h2 className="section-title" style={{ marginTop: 0, marginBottom: 10 }}>
            活动与评论搜索结果
          </h2>
          {extra.activities.length > 0 ? (
            <div style={{ marginBottom: 12 }}>
              <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
                相关活动
              </div>
              <ul className="list">
                {extra.activities.map((a) => (
                  <li key={`activity-${a.id}`}>
                    <Link href={`/huodong/${a.id}`}>
                      <span className="item-title">{a.title}</span>
                      <div className="item-meta">
                        <span>{a.platform}</span>
                        <span>
                          {dateOnly(a.start_at)} 至 {dateOnly(a.end_at)}
                        </span>
                      </div>
                      {a.content ? (
                        <div className="dim" style={{ fontSize: 13 }}>
                          {plainSummary(a.content, 120)}
                        </div>
                      ) : null}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {extra.comments.length > 0 ? (
            <div>
              <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
                相关评论
              </div>
              <ul className="list">
                {extra.comments.map((c) => (
                  <li key={`comment-${c.id}`}>
                    <Link href={`/p/${c.post_id}#comment-${c.id}`}>
                      <span className="item-title">{c.post_title}</span>
                      <div className="item-meta">
                        <span>{c.author}</span>
                        <span>{c.created_at}</span>
                      </div>
                      <div className="dim" style={{ fontSize: 13 }}>
                        {plainSummary(c.content, 160)}
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
