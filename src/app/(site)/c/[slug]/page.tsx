import type { Metadata } from "next";
import { Suspense, cache } from "react";
import { notFound } from "next/navigation";
import Feed from "@/components/feed";
import FilterBar from "@/components/filter-bar";
import Pagination from "@/components/pagination";
import Ranking from "@/components/ranking";
import TbMaterialPicks from "@/components/tb-material-picks";
import { materialSlotForChannel } from "@/lib/tb-material-keyword";
import {
  findPushRule,
  getActiveAds,
  getChannelBySlug,
  getPlatforms,
  listPosts,
  rankPosts,
  PAGE_SIZE,
} from "@/lib/queries";
import { hasPostFilters, parsePostFilters, postFilterQuery } from "@/lib/post-filters";
import { toFeedItems } from "@/lib/feed-items";
import { safeColor } from "@/lib/safe-url";
import { currentUser } from "@/lib/user-auth";
import { headers } from "next/headers";
import { SITE_URL, itemListJsonLd, jsonLdSafe } from "@/lib/seo-geo";
import { toggleChannelSubscribeAction } from "../../settings/notify/actions";

export const dynamic = "force-dynamic";

/** metadata 与页面共用一次频道查询（React cache 按请求隔离） */
const getChannelOnce = cache(getChannelBySlug);

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string }>;
}): Promise<Metadata> {
  // Next 16：params 与 searchParams 都是 Promise；互不依赖，并行 await
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const channel = await getChannelOnce(slug);
  if (!channel) {
    // 软 404：Next 16 流式渲染下状态码已发 200，metadata 里的 notFound() 改不了它。
    // 这里至少让搜索引擎不要收录（页面组件仍会 notFound() 渲染 404 UI）。
    return { title: "频道不存在", robots: { index: false, follow: false } };
  }
  // 与 queries.ts 的 page 封顶一致，避免 ?page=999999 生成不存在的 canonical
  const page = Math.min(Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1), 200);
  return {
    title: page > 1 ? `${channel.name}线报（第 ${page} 页）` : `${channel.name}线报`,
    description: `${channel.name}频道：${channel.description || "实时更新线报"}。线报局实时聚合。`,
    // 自引用：第 1 页 /c/{slug}，第 2 页起 ?page=n；筛选参数仍按既有策略丢弃，
    // 避免每个筛选组合变成独立可索引页
    alternates: {
      canonical: page > 1 ? `/c/${channel.slug}?page=${page}` : `/c/${channel.slug}`,
      types: { "application/rss+xml": "/rss.xml" },
    },
  };
}

export default async function ChannelPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{
    page?: string;
    sub?: string;
    unsub?: string;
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
  }>;
}) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const channel = await getChannelOnce(slug);
  if (!channel) notFound();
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
  // 无效 slug 不能白跑列表/排行/广告查询，也不能把空结果写进跨请求 TTL 缓存
  const user = await currentUser();
  const [{ items, total, pages, page: effectivePage }, rank, ads, subscribedRule, platforms] =
    await Promise.all([
      listPosts({ slug, page, filters, includeExpired: filters.showExpired }),
      rankPosts("1h"),
      getActiveAds(),
      user ? findPushRule(user.id, "channel", channel.slug) : Promise.resolve(null),
      getPlatforms(),
    ]);
  const ad =
    ads[0] && !filters.hideAds
      ? {
          title: ads[0].title,
          description: ads[0].description,
          url: ads[0].url,
          position: ads[0].position,
        }
      : undefined;
  // 频道页 ItemList：与首页同口径，body 流 + 同 nonce + 唯一 jsonLdSafe
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const itemList = jsonLdSafe(
    itemListJsonLd(
      SITE_URL,
      `${channel.name}频道线报`,
      items.map((p) => ({ id: p.id, title: p.title }))
    )
  );

  // 「相关好物 · 广告」固定白名单品类与固定推广词：优先合法 category，其次静态 slug 映射，最后默认品类；
  // 原始 slug 与任何用户输入都不会进入物料接口。
  const materialSlot = materialSlotForChannel(channel.slug, filters.category);

  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: itemList }}
      />
      <h1 className="sr-only">
        {channel.name}频道 · 最新线报{effectivePage > 1 ? `（第 ${effectivePage} 页）` : ""}
      </h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        <span
          className="prefix"
          style={{ color: safeColor(channel.color), width: 20, height: 20, lineHeight: "18px" }}
        >
          {channel.prefix}
        </span>
        {channel.name}
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {channel.description}
        </span>
        <span style={{ flex: 1 }} />
        <form action={toggleChannelSubscribeAction}>
          <input type="hidden" name="slug" value={channel.slug} />
          <input type="hidden" name="page" value={effectivePage} />
          <input type="hidden" name="category" value={filters.category} />
          <input type="hidden" name="platform" value={filters.platform} />
          <input type="hidden" name="minPrice" value={filters.minPrice ?? ""} />
          <input type="hidden" name="maxPrice" value={filters.maxPrice ?? ""} />
          <input type="hidden" name="dateFrom" value={filters.dateFrom} />
          <input type="hidden" name="dateTo" value={filters.dateTo} />
          <input type="hidden" name="coupon" value={filters.coupon ? "1" : ""} />
          <input type="hidden" name="hideAds" value={filters.hideAds ? "1" : ""} />
          <input type="hidden" name="sort" value={filters.sort} />
          <button className={`btn${subscribedRule ? " btn-brand" : ""}`} type="submit">
            {subscribedRule ? "已订阅 · 取消" : user ? "订阅本频道" : "登录后订阅本频道"}
          </button>
        </form>
      </div>

      {sp.unsub ? (
        <div className="notice" style={{ marginBottom: 12 }}>
          已取消订阅这个频道。
        </div>
      ) : sp.sub ? (
        <div className="notice" style={{ marginBottom: 12 }}>
          {sp.sub === "limit"
            ? "规则已达 20 条上限，请到推送设置里清理。"
            : sp.sub === "rate"
              ? "操作太频繁，请稍后再试。"
              : "已订阅：这个频道的新线报会推送到你的浏览器（需先在推送设置里开启浏览器推送）。"}
        </div>
      ) : null}

      <FilterBar
        base={`/c/${channel.slug}`}
        filters={filters}
        platforms={platforms}
        total={total}
      />

      {/* 「相关好物 · 广告」独立位（首屏：筛选条与信息流之间）：只用白名单品类固定词；
          未配置 TB_MATERIAL_ENABLED 或 hideAds 时组件返回 null（零请求零输出）；
          Suspense 隔离外部物料接口，慢请求不阻塞频道主内容 */}
      <Suspense fallback={null}>
        <TbMaterialPicks
          keyword={materialSlot.keyword}
          category={materialSlot.category}
          hideAds={Boolean(filters.hideAds)}
          limit={8}
          rotationKey={`channel:${channel.slug}:${effectivePage}`}
        />
      </Suspense>

      <Feed
        key={`channel|${channel.slug}|${effectivePage}|${postFilterQuery(filters)}`}
        items={toFeedItems(items)}
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        channel={channel.slug}
        ad={ad}
        // 增量接口 /api/feed 不带筛选条件：开着 SSE 会把不符合条件的淘宝/超价
        // 新帖插进筛选结果，服务端筛选会被静默污染，因此筛选时关掉实时追加。
        liveEnabled={!hasPostFilters(filters)}
        hideDuplicates={filters.hideDuplicates}
      />

      <Pagination
        page={effectivePage}
        pages={pages}
        base={`/c/${channel.slug}${postFilterQuery(filters)}`}
      />

      <div className="aside">
        <div className="section-title">本频道热门</div>
        <Ranking initial={rank} />
      </div>
    </>
  );
}
