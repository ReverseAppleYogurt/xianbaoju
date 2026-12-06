import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { listFootprints } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { relativeTime } from "@/lib/format";
import { IconComment } from "@/components/icons";
import { logoutAction } from "../login/actions";

export const metadata: Metadata = { title: "浏览足迹", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function FootprintsPage() {
  const user = await currentUser();
  if (!user) redirect("/login?next=/footprints");

  const items = await listFootprints(user.id);

  return (
    <>
      <h1 className="sr-only">浏览足迹</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        浏览足迹
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {user.nickname} · 最近 {items.length} 条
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
                <b className="prefix" style={{ color: p.channel_color }}>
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

      {items.length === 0 && (
        <div className="empty">
          还没有浏览足迹。
          <Link href="/" style={{ color: "var(--color-primary)" }}>
            去线报流逛逛
          </Link>
        </div>
      )}
    </>
  );
}
