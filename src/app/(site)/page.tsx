import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { headers } from "next/headers";
import ChannelBar from "@/components/channel-bar";
import Feed from "@/components/feed";
import FilterBar from "@/components/filter-bar";
import GroupQrCard from "@/components/group-qr-card";
import Pagination from "@/components/pagination";
import Ranking from "@/components/ranking";
import ShareBar from "@/components/share-bar";
import SiteQrCard from "@/components/site-qr-card";
import TbMaterialPicks from "@/components/tb-material-picks";
import {
  getActiveAds,
  getChannels,
  getPlatforms,
  listPosts,
  PAGE_SIZE,
  rankPosts,
} from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { hasPostFilters, parsePostFilters, postFilterQuery } from "@/lib/post-filters";
import { defaultMaterialSlot, materialSlotForCategory } from "@/lib/tb-material-keyword";
import { buildListingSeo, type ListingSearchParams } from "@/lib/listing-seo";
import { POST_CATEGORIES } from "@/lib/post-categories";
import { SITE_NAME, SITE_URL, itemListJsonLd, jsonLdSafe, normalizeSite } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

/**
 * 首页 metadata 统一由 buildListingSeo 生成：absolute title 跳过根布局模板，
 * 分页/品类落地页自引用 canonical，筛选组合与深分页 noindex,follow，
 * 并补回页面级 alternates 的 RSS autodiscovery。
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<ListingSearchParams>;
}): Promise<Metadata> {
  return buildListingSeo({ kind: "home", searchParams: await searchParams });
}

/**
 * 首页：零图、一行一条、SSR 直出。
 *
 * 活动磁贴/排行/PWA 都已有独立入口（/huodong、/rank/[window]、/app），
 * 首页保持「搜索 + 频道 + 50 条列表 + 分页」的信息密度；仅当后台配置了有效推广位时，
 * 由 Feed 在指定位置插入 1 条标注「推广」的入口（默认种子广告仍处于激活状态），让首页内容也具备变现能力。
 */
export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<ListingSearchParams>;
}) {
  const sp = await searchParams;
  // 与 buildListingSeo 的 firstValue 同口径：重复 ?page 取首个值，保证 canonical 与列表页码一致；
  // Math.floor 必不可少：?page=2.5 会让 OFFSET 变成小数，SQLite 侧静默跳过/重复条目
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

  // 五项查询一次性并行；推广位与排行查询异常降级为空，不拖垮信息流
  const [{ items, total, pages, page: effectivePage }, channels, platforms, ads, rank] =
    await Promise.all([
      listPosts({ page, filters, includeExpired: filters.showExpired }),
      getChannels(),
      getPlatforms(),
      getActiveAds().catch(() => []),
      rankPosts("1h").catch(() => []),
    ]);
  const topChannels = channels.filter((c) => c.post_count > 0).slice(0, 16);
  // 首页物料位：有合法品类筛选用对应固定词，否则用默认白名单品类（用户输入永不进物料接口）
  const materialSlot = materialSlotForCategory(filters.category) ?? defaultMaterialSlot();
  // 品类落地页用 parsePostFilters 白名单化后的品类名（与 metadata 同取首个值），
  // 避免把原始 category query 写进 H1 / 结构化数据，也兼容 Next 16 的 string[] 参数
  const categoryKey = filters.category;
  const categoryLabel = categoryKey
    ? POST_CATEGORIES.find((c) => c.key === categoryKey)?.label
    : undefined;
  // 分享链接先归一站点根地址（与详情页 SITE_URL 归一口径一致），避免 NEXT_PUBLIC_SITE_URL 带尾斜杠产出 //?utm_source=...
  const shareSiteUrl = normalizeSite(SITE_URL);
  // 列表页 ItemList：放 body 流、带与 CSP 同一 nonce，走唯一 jsonLdSafe 入口
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const itemList = jsonLdSafe(
    itemListJsonLd(
      SITE_URL,
      categoryLabel
        ? `${categoryLabel}线报${effectivePage > 1 ? `第${effectivePage}页` : ""}`
        : effectivePage > 1
          ? `线报局最新线报第${effectivePage}页`
          : `${SITE_NAME}最新线报`,
      items.map((p) => ({ id: p.id, title: p.title }))
    )
  );

  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: itemList }}
      />
      <h1 className="sr-only">
        {categoryLabel
          ? `${categoryLabel} · 最新好价线报${effectivePage > 1 ? `（第 ${effectivePage} 页）` : ""}`
          : effectivePage > 1
            ? `线报局 · 最新线报（第 ${effectivePage} 页）`
            : "线报局 · 全网实时好价与羊毛线报"}
      </h1>

      <div className="home-grid">
        <div className="home-stream">
          <ChannelBar
            channels={topChannels.map(({ slug, name, prefix, color }) => ({
              slug,
              name,
              prefix,
              color,
            }))}
          />

          <FilterBar base="/" filters={filters} platforms={platforms} total={total} />

          <Feed
            key={`home|${effectivePage}|${postFilterQuery(filters)}`}
            items={toFeedItems(items)}
            ad={filters.hideAds ? undefined : ads[0]}
            total={total}
            pageSize={PAGE_SIZE}
            page={effectivePage}
            liveEnabled={!hasPostFilters(filters)}
            hideDuplicates={filters.hideDuplicates}
          />

          <Pagination page={effectivePage} pages={pages} base={`/${postFilterQuery(filters)}`} />

          {/* 「相关好物 · 广告」独立位（首页信息流最底部，分页之后）：固定白名单品类词，hideAds 时零输出；
              外部物料接口走 Suspense 流式补充，慢请求不阻塞主内容首屏 */}
          <Suspense fallback={null}>
            <TbMaterialPicks
              keyword={materialSlot.keyword}
              category={materialSlot.category}
              hideAds={Boolean(filters.hideAds)}
              limit={8}
              rotationKey={`home:${effectivePage}`}
            />
          </Suspense>
        </div>

        <aside className="home-rail" aria-label="热门排行侧栏">
          <Ranking initial={rank.slice(0, 10)} limit={10} />
          <Link href="/rank/1h" className="rank-more">
            查看完整排行 →
          </Link>
          <section className="panel share-panel" aria-label="分享本站">
            <div className="panel-head">
              <span className="share-panel-title">分享本站</span>
            </div>
            <ShareBar
              title="线报局 - 实时线报 · 好价羊毛一网打尽"
              url={shareSiteUrl ? `${shareSiteUrl}/${postFilterQuery(filters)}` : ""}
              utmMedium="site"
            />
            <SiteQrCard />
          </section>
          <GroupQrCard />
        </aside>
      </div>
    </>
  );
}
