import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { listFootprints } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { relativeTime } from "@/lib/format";
import { IconComment } from "@/components/icons";
import { logoutAction } from "../login/actions";
import { FOOTPRINT_PAGE_SIZE, decodeCursor, encodeCursor } from "@/lib/footprint-cursor";
import { safeColor } from "@/lib/safe-url";

export const metadata: Metadata = { title: "浏览足迹", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function FootprintsPage({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string | string[] }>;
}) {
  const user = await currentUser();
  if (!user) redirect("/login?next=/footprints");

  const params = await searchParams;
  const cursor = decodeCursor(params.cursor);
  if (params.cursor !== undefined && !cursor) redirect("/footprints");

  const items = await listFootprints(user.id, FOOTPRINT_PAGE_SIZE, cursor ?? undefined);
  const last = items[items.length - 1];
  const nextCursor =
    items.length === FOOTPRINT_PAGE_SIZE && last
      ? encodeCursor({ createdAt: last.viewed_at, postId: last.id })
      : null;

  return (
    <>
      <h1 className="sr-only">浏览足迹</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        浏览足迹
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {user.nickname} · {cursor ? "本页" : "最近"} {items.length} 条
        </span>
        <form action={logoutAction} style={{ marginLeft: "auto" }}>
          <button className="mini-btn" type="submit">
            退出登录
          </button>
        </form>
      </div>

      <ul className="list">
        {items.map((p) => (
          <li key={p.id}>
            <Link href={`/p/${p.id}`}>
              <span className="item-title">
                <b className="prefix" style={{ color: safeColor(p.channel_color) }}>
                  {p.channel_prefix}
                </b>
                {p.title}
              </span>
              <div className="item-meta">
                <span>
                  浏览于 <time dateTime={p.viewed_at}>{relativeTime(p.viewed_at)}</time>
                </span>
                <span className="meta-icon">
                  <IconComment />
                  {p.comment_count}
                </span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      <div className="section-title" style={{ marginTop: 16 }}>
        {cursor ? (
          <Link href="/footprints" className="mini-btn">
            回到最新
          </Link>
        ) : (
          <span className="dim" style={{ fontSize: 12 }}>
            每页 {FOOTPRINT_PAGE_SIZE} 条
          </span>
        )}
        {nextCursor ? (
          <Link
            href={`/footprints?cursor=${encodeURIComponent(nextCursor)}`}
            className="mini-btn"
            style={{ marginLeft: "auto" }}
          >
            下一页
          </Link>
        ) : null}
      </div>

      {items.length === 0 && (
        <div className="empty">
          {cursor ? "足迹已经到底了。" : "还没有浏览足迹。"}
          <Link href={cursor ? "/footprints" : "/"} style={{ color: "var(--color-primary)" }}>
            {cursor ? "回到最新" : "去线报流逛逛"}
          </Link>
        </div>
      )}
    </>
  );
}
