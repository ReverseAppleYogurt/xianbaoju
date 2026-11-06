import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import Ranking from "@/components/ranking";
import { getActiveAds, getChannelBySlug, listPosts, rankPosts, PAGE_SIZE } from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const channel = await getChannelBySlug(slug);
  if (!channel) return { title: "频道不存在" };
  return {
    title: `${channel.name}线报`,
    description: `${channel.name}频道：${channel.description || "实时更新线报"}。线报局实时聚合。`,
    alternates: { canonical: `/c/${channel.slug}` },
  };
}

export default async function ChannelPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const channel = await getChannelBySlug(slug);
  if (!channel) notFound();

  const page = Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1);
  const [{ items, total, pages, page: effectivePage }, rank, ads] = await Promise.all([
    listPosts({ slug, page }),
    rankPosts("1h"),
    getActiveAds(),
  ]);
  const ad = ads[0]
    ? {
        title: ads[0].title,
        description: ads[0].description,
        url: ads[0].url,
        position: ads[0].position,
      }
    : undefined;

  return (
    <>
      <h1 className="sr-only">频道线报</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        <span
          className="prefix"
          style={{ color: channel.color, width: 20, height: 20, lineHeight: "18px" }}
        >
          {channel.prefix}
        </span>
        {channel.name}
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {channel.description}
        </span>
      </div>

      <Feed
        items={toFeedItems(items)}
        total={total}
        pageSize={PAGE_SIZE}
        page={effectivePage}
        channel={channel.slug}
        ad={ad}
      />

      <Pagination page={effectivePage} pages={pages} base={`/c/${channel.slug}`} />

      <div className="aside">
        <div className="section-title">本频道热门</div>
        <Ranking initial={rank} />
      </div>
    </>
  );
}
