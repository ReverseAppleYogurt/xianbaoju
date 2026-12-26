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
import { SITE_NAME, SITE_URL, itemListJsonLd, jsonLdSafe } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

type HomeSearchParams = {
  page?: string;
  category?: string;
  platform?: string;
  minPrice?: string;
  maxPrice?: string;
  dateFrom?: string;
  dateTo?: string;
  coupon?: string;
  hideAds?: string;
  showExpired?: string;
  hideDuplicates?: string;
  sort?: string;
};

/**
 * 首页 metadata：title 用 absolute 跳过根布局的 "%s - 线报局" 模板，
 * 否则会输出「线报局 - 实时线报… - 线报局」。
 * 用 generateMetadata 而非常量 metadata，只为拿到 searchParams 生成自引用 canonical：
 * /?page=2 不能 canonical 回 /，否则第 2 页起的内容在索引里会被并进首页。
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}): Promise<Metadata> {
  const sp = await searchParams;
  // 与 queries.ts 的 page 封顶保持一致，避免 ?page=999999 生成不存在的 canonical
  const page = Math.min(Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1), 200);
  return {
    title: {
      absolute:
        page > 1 ? `线报局 · 最新线报（第 ${page} 页）` : "线报局 - 实时线报 · 好价羊毛一网打尽",
    },
    description:
      "线报局实时聚合全网电商活动、红包、好价与羊毛线报，按频道与热度整理，支持 Bark / ntfy / 钉钉 / 飞书 推送，站内持续更新。",
    alternates: {
      canonical: page > 1 ? `/?page=${page}` : "/",
      // 页面级 alternates 会整体覆盖根布局的 alternates，RSS autodiscovery 必须补回
      types: { "application/rss+xml": "/rss.xml" },
    },
  };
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
  searchParams: Promise<HomeSearchParams>;
}) {
  const sp = await searchParams;
  // Math.floor 必不可少：?page=2.5 会让 OFFSET 变成小数，SQLite 侧静默跳过/重复条目
  const page = Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1);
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
  // 列表页 ItemList：放 body 流、带与 CSP 同一 nonce，走唯一 jsonLdSafe 入口
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const itemList = jsonLdSafe(
    itemListJsonLd(
      SITE_URL,
      effectivePage > 1 ? `线报局最新线报第${effectivePage}页` : `${SITE_NAME}最新线报`,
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
        {effectivePage > 1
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
              url={SITE_URL ? `${SITE_URL}/${postFilterQuery(filters)}` : ""}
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
