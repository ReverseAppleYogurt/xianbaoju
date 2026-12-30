import type { Metadata } from "next";
import Link from "next/link";
import { rankLowestPrices } from "@/lib/queries";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeColor } from "@/lib/safe-url";
import type { RankedLowPrice } from "@/lib/price-rank";

export const dynamic = "force-dynamic";

const DESC = "近 24 小时 · 按券后价从低到高 · 同价时优惠力度大者靠前";

// 频道字段由查询额外带出，公共 RankedLowPrice 类型不承诺它们，展示层在这里收口。
type LowPriceRow = RankedLowPrice & {
  channel_prefix: string;
  channel_color: string;
  channel_name: string;
};

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: "最低价排行",
    description: `最低价排行：${DESC}。`,
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 16),
      "最低价排行",
      "好价排行",
      "历史低价",
      "券后价",
      "白菜价"
    ),
    alternates: { canonical: "/low-price" },
  };
}

export default async function LowPricePage() {
  const rows = (await rankLowestPrices(20)) as LowPriceRow[];

  return (
    <>
      <h1 className="sr-only">最低价排行</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        最低价排行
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
                {row.percent !== null && <span>省 {row.percent}%</span>}
                <span>券后 ¥{row.finalPrice}</span>
                <span>{row.channel_name}</span>
              </div>
            </Link>
          </li>
        ))}
      </ul>

      {rows.length === 0 && <div className="empty">近 24 小时没有有效价格的线报。</div>}
    </>
  );
}
