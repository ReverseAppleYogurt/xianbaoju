import type { Metadata } from "next";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import { listPosts, PAGE_SIZE } from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { recordSearchQuery } from "@/lib/suggest";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}): Promise<Metadata> {
  const { q } = await searchParams;
  return {
    title: q ? `搜索「${q}」` : "搜索",
    description: q ? `线报局中关于「${q}」的最新线报。` : "搜索全站线报",
    robots: { index: false, follow: true },
  };
}

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  const page = Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1);

  const {
    items,
    total,
    pages,
    page: effectivePage,
  } = q ? await listPosts({ q, page }) : { items: [], total: 0, pages: 1, page: 1 };

  // 只统计首页的搜索词（翻页不算新搜索），且不阻塞渲染
  if (q && page === 1) void recordSearchQuery(q).catch(() => {});

  return (
    <>
      <h1 className="sr-only">{q ? `搜索「${q}」` : "搜索线报"}</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        {q ? `搜索「${q}」` : "搜索线报"}
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {q ? `共 ${total} 条结果` : "输入关键词，如：纸巾 / 京东 / 红包"}
        </span>
      </div>

      <Feed
        items={toFeedItems(items)}
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        keyword={q || "empty"}
      />

      {total > 0 && (
        <Pagination
          page={effectivePage}
          pages={pages}
          base={`/search?q=${encodeURIComponent(q)}`}
        />
      )}
    </>
  );
}
