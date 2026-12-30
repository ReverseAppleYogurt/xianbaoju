import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { rankPosts } from "@/lib/queries";
import type { RankWindow } from "@/lib/types";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeColor } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

const META: Record<RankWindow, { label: string; desc: string }> = {
  "1h": { label: "一小时排行", desc: "最近 1 小时转链点击与热度综合排名" },
  "3h": { label: "三小时排行", desc: "最近 3 小时转链点击与热度综合排名" },
  "6h": { label: "六小时排行", desc: "最近 6 小时转链点击与热度综合排名" },
};

function isRankWindow(raw: string): raw is RankWindow {
  return raw === "1h" || raw === "3h" || raw === "6h";
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ window: string }>;
}): Promise<Metadata> {
  const { window } = await params;
  // 非法窗口直接 404：不能归一化成 1h 再给出可索引 canonical（会制造重复页）
  if (!isRankWindow(window)) notFound();
  return {
    title: META[window].label,
    description: `${META[window].label}：${META[window].desc}。`,
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 16),
      META[window].label,
      "热门线报",
      "点击排行",
      "热度排行",
      "优惠排行"
    ),
    alternates: { canonical: `/rank/${window}` },
  };
}

export default async function RankPage({ params }: { params: Promise<{ window: string }> }) {
  const { window } = await params;
  if (!isRankWindow(window)) notFound();
  const key = window;
  const rows = await rankPosts(key);

  return (
    <>
      <h1 className="sr-only">热门排行</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        热门排行
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {META[key].desc}
        </span>
      </div>

      <div className="tabs" style={{ marginBottom: 12, marginLeft: 0 }}>
        {(Object.keys(META) as RankWindow[]).map((k) => (
          <Link
            key={k}
            href={`/rank/${k}`}
            className={`tab${k === key ? " active" : ""}`}
            style={{ fontSize: 13, padding: "5px 10px" }}
          >
            {META[k].label}
          </Link>
        ))}
      </div>

      <ul className="list">
        {rows.map((row, index) => (
          <li key={row.id}>
            <Link href={`/p/${row.id}`}>
              <span
                className={`rank-no${index < 3 ? ` r${index + 1}` : ""}`}
                style={{ flex: "0 0 26px", fontSize: 14 }}
              >
                {index + 1}
              </span>
              <span className="item-title">
                <b className="prefix" style={{ color: safeColor(row.channel_color) }}>
                  {row.channel_prefix}
                </b>
                {row.title}
              </span>
              <div className="item-meta">
                <span>{row.channel_name}</span>
                <span>{row.window_clicks_clean} 次转链</span>
                <span>热度 {row.hot}</span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      {rows.length === 0 && <div className="empty">这个时间窗口还没有数据。</div>}
    </>
  );
}
