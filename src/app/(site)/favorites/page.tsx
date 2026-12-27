import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { listFavorites } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { relativeTime } from "@/lib/format";
import { displayAccountLabel } from "@/lib/oauth-identity";
import { safeColor } from "@/lib/safe-url";
import { IconComment } from "@/components/icons";
import { logoutAction } from "../login/actions";

export const metadata: Metadata = { title: "我的收藏", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function FavoritesPage() {
  const user = await currentUser();
  if (!user) redirect("/login?next=/favorites");

  const items = await listFavorites(user.id);

  return (
    <>
      <h1 className="sr-only">我的收藏</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        我的收藏
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {user.nickname}（{displayAccountLabel(user.email)}）· {items.length} 条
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
                <time dateTime={p.published_at}>{relativeTime(p.published_at)}</time>
                <span className="meta-icon">
                  <IconComment />
                  {p.comment_count}
                </span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      {items.length === 0 && (
        <div className="empty">
          还没有收藏。
          <Link href="/" style={{ color: "var(--color-primary)" }}>
            去线报流逛逛
          </Link>
        </div>
      )}
    </>
  );
}
