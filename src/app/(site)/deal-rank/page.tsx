import type { Metadata } from "next";
import Link from "next/link";
import { rankDeals } from "@/lib/queries";
import type { RankedDeal } from "@/lib/discount";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeColor } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

const DESC = "近 24 小时 · 按优惠比例降序 · 仅收录能解析出原价与券后价的线报";

// 频道字段由查询额外带出，公共 RankedDeal 类型不承诺它们，展示层在这里收口。
type DealRow = RankedDeal & {
  channel_prefix: string;
  channel_color: string;
  channel_name: string;
};

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: "最划算排行",
    description: `最划算排行：${DESC}。`,
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 16),
      "最划算排行",
      "优惠比例",
      "折扣排行",
      "券后价",
      "省钱线报"
    ),
    alternates: { canonical: "/deal-rank" },
  };
}

export default async function DealRankPage() {
  const rows = (await rankDeals(20)) as DealRow[];

  return (
    <>
      <h1 className="sr-only">最划算排行</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        最划算排行
        <span className="dim" style={{ letterSpacing: 0, fontSize: 12 }}>
          {DESC}
        </span>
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
                <span>省 {row.percent}%</span>
                <span>原价 ¥{row.originalPrice}</span>
                <span>券后 ¥{row.finalPrice}</span>
                <span>{row.channel_name}</span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      {rows.length === 0 && <div className="empty">近 24 小时没有可计算优惠比例的线报。</div>}
    </>
  );
}
