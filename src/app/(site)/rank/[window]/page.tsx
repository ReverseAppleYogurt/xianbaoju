import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { rankPosts } from "@/lib/queries";
import type { RankWindow } from "@/lib/types";

export const dynamic = "force-dynamic";

const META: Record<RankWindow, { label: string; desc: string }> = {
  "1h": { label: "一小时排行", desc: "最近 1 小时转链点击与热度综合排名" },
  "3h": { label: "三小时排行", desc: "最近 3 小时转链点击与热度综合排名" },
  "6h": { label: "六小时排行", desc: "最近 6 小时转链点击与热度综合排名" },
};

function normalize(raw: string): RankWindow {
  return raw === "3h" || raw === "6h" ? raw : "1h";
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ window: string }>;
}): Promise<Metadata> {
  const { window } = await params;
  const key = normalize(window);
  return {
    title: META[key].label,
    description: `${META[key].label}：${META[key].desc}。`,
    alternates: { canonical: `/rank/${key}` },
  };
}

export default async function RankPage({ params }: { params: Promise<{ window: string }> }) {
  const { window } = await params;
  if (!["1h", "3h", "6h"].includes(window)) notFound();
  const key = normalize(window);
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
            <Link href={`/p/${row.id}`} target="_blank" rel="noopener">
              <span
                className={`rank-no${index < 3 ? ` r${index + 1}` : ""}`}
                style={{ flex: "0 0 26px", fontSize: 14 }}
              >
                {index + 1}
              </span>
              <span className="item-title">
                <b className="prefix" style={{ color: row.channel_color }}>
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
