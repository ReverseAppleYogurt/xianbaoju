import type { Metadata } from "next";
import { cache } from "react";
import { notFound } from "next/navigation";
import Feed from "@/components/feed";
import Pagination from "@/components/pagination";
import Ranking from "@/components/ranking";
import {
  findPushRule,
  getActiveAds,
  getChannelBySlug,
  listPosts,
  rankPosts,
  PAGE_SIZE,
} from "@/lib/queries";
import { toFeedItems } from "@/lib/feed-items";
import { safeColor } from "@/lib/safe-url";
import { currentUser } from "@/lib/user-auth";
import { toggleChannelSubscribeAction } from "../../settings/notify/actions";

export const dynamic = "force-dynamic";

/** metadata 与页面共用一次频道查询（React cache 按请求隔离） */
const getChannelOnce = cache(getChannelBySlug);

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const channel = await getChannelOnce(slug);
  if (!channel) {
    // 软 404：Next 16 流式渲染下状态码已发 200，metadata 里的 notFound() 改不了它。
    // 这里至少让搜索引擎不要收录（页面组件仍会 notFound() 渲染 404 UI）。
    return { title: "频道不存在", robots: { index: false, follow: false } };
  }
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
  searchParams: Promise<{ page?: string; sub?: string; unsub?: string }>;
}) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const channel = await getChannelOnce(slug);
  if (!channel) notFound();
  const page = Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1);
  // 无效 slug 不能白跑列表/排行/广告查询，也不能把空结果写进跨请求 TTL 缓存
  const user = await currentUser();
  const [{ items, total, pages, page: effectivePage }, rank, ads, subscribedRule] =
    await Promise.all([
      listPosts({ slug, page }),
      rankPosts("1h"),
      getActiveAds(),
      user ? findPushRule(user.id, "channel", channel.slug) : Promise.resolve(null),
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
