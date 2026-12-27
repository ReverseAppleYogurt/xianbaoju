import type { Metadata } from "next";
import { Suspense } from "react";
import { headers } from "next/headers";
import Feed from "@/components/feed";
import FilterBar from "@/components/filter-bar";
import Pagination from "@/components/pagination";
import TbMaterialPicks from "@/components/tb-material-picks";
import { getPlatforms, listPosts, PAGE_SIZE } from "@/lib/queries";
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
  const q = (rawQ ?? "").trim();
  return {
    title: q ? `搜索「${q}」` : "搜索",
    description: q ? `线报局中关于「${q}」的最新线报。` : "搜索全站线报",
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
  const q = (rawQ ?? "").trim();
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

  const [result, platforms] = await Promise.all([
    showResults
      ? listPosts({ q, page, filters, includeExpired: filters.showExpired })
      : Promise.resolve({ items: [], total: 0, pages: 1, page: 1 }),
    getPlatforms(),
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
    </>
  );
}
