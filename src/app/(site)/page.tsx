import Link from "next/link";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import { getChannels, listPosts, PAGE_SIZE } from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { safeColor } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

/**
 * 首页：零图、一行一条、SSR 直出。
 *
 * 活动磁贴/排行/PWA/广告都已有独立入口（/huodong、/rank/[window]、/app），
 * 首页只保留「搜索 + 频道 + 50 条列表 + 分页」，对齐线报站「扫一眼」的使用场景。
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
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        liveEnabled
      />

      <Pagination page={effectivePage} pages={pages} base="/" />
    </>
  );
}
