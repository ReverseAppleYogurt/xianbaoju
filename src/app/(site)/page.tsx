import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import { getActiveAds, getChannels, listPosts, PAGE_SIZE } from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { safeColor } from "@/lib/safe-url";
import { SITE_NAME, SITE_URL, itemListJsonLd, jsonLdSafe } from "@/lib/seo-geo";

export const dynamic = "force-dynamic";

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
  searchParams: Promise<{ page?: string }>;
}) {
  const sp = await searchParams;
  // Math.floor 必不可少：?page=2.5 会让 OFFSET 变成小数，SQLite 侧静默跳过/重复条目
  const page = Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1);

  const [{ items, total, pages, page: effectivePage }, channels] = await Promise.all([
    listPosts({ page }),
    getChannels(),
  ]);
  // 推广位查询异常不能拖垮首页：降级为空数组，信息流照常 SSR 直出
  const ads = await getActiveAds().catch(() => []);
  const topChannels = channels.filter((c) => c.post_count > 0).slice(0, 16);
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

      <div className="chan-scroll">
        <nav className="chan-bar" aria-label="频道">
          {topChannels.map((c) => (
            <Link key={c.slug} className="chan" href={`/c/${c.slug}`}>
              <b style={{ color: safeColor(c.color) }}>{c.prefix}</b>
              {c.name}
            </Link>
          ))}
        </nav>
      </div>

      <Feed
        items={toFeedItems(items)}
        ad={ads[0]}
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        liveEnabled
      />

      <Pagination page={effectivePage} pages={pages} base="/" />
    </>
  );
}
