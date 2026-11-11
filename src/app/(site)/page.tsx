import Link from "next/link";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import { getActiveAds, getChannels, listPosts, PAGE_SIZE } from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { safeColor } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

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

  return (
    <>
      <h1 className="sr-only">线报局 · 全网实时好价与羊毛线报</h1>

      <nav className="chan-bar" aria-label="频道">
        {topChannels.map((c) => (
          <Link key={c.slug} className="chan" href={`/c/${c.slug}`}>
            <b style={{ color: safeColor(c.color) }}>{c.prefix}</b>
            {c.name}
          </Link>
        ))}
      </nav>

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
