import type { Metadata } from "next";
import Link from "next/link";
import { getChannels } from "@/lib/queries";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeColor } from "@/lib/safe-url";

export const metadata: Metadata = {
  title: "全部频道",
  description:
    "线报局的全部采集频道：精选频道、豆瓣小组、微博线报与其他线报，按数码、家电、食品生鲜、母婴、美妆等品类浏览线报内容与发布时间。",
  keywords: pageKeywords(
    [
      "全部频道",
      "频道导航",
      "品类浏览",
      "食品生鲜",
      "母婴育儿",
      "家用电器",
      "数码电子",
      "家居日用",
      "美妆个护",
      "采集线报",
      "线报内容",
      "发布时间",
      "频道订阅",
    ],
    SITE_CORE_KEYWORDS
  ),
  alternates: { canonical: "/nav" },
};

export const dynamic = "force-dynamic";

const categoryLinkStyle = {
  display: "block",
  padding: "12px 14px",
  border: "var(--border)",
  borderRadius: 8,
  fontSize: 13,
  fontWeight: 500,
};

export default async function NavPage() {
  const allChannels = await getChannels();
  // 空频道点进去就是空列表，对访客没有价值；但全部为空时仍回退展示，避免整页空白
  const visible = allChannels.filter((c) => c.post_count > 0);
  const channels = visible.length ? visible : allChannels;
  const groups: { name: string; items: typeof channels }[] = [];
  for (const c of channels) {
    const found = groups.find((g) => g.name === c.grp);
    if (found) found.items.push(c);
    else groups.push({ name: c.grp, items: [c] });
  }

  return (
    <>
      <h1 className="sr-only">全部频道</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        全部频道
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          每个频道对应一个采集源分组
        </span>
      </div>

      <section style={{ marginBottom: 26 }}>
        <h2 style={{ fontSize: 14, marginBottom: 10, color: "var(--color-text-secondary)" }}>
          按品类浏览
        </h2>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
            gap: 10,
          }}
        >
          <Link href="/?category=food" style={categoryLinkStyle}>
            食品生鲜
          </Link>
          <Link href="/?category=baby" style={categoryLinkStyle}>
            母婴育儿
          </Link>
          <Link href="/?category=appliance" style={categoryLinkStyle}>
            家用电器
          </Link>
          <Link href="/?category=digital" style={categoryLinkStyle}>
            数码电子
          </Link>
          <Link href="/?category=home" style={categoryLinkStyle}>
            家居日用
          </Link>
          <Link href="/?category=beauty" style={categoryLinkStyle}>
            美妆个护
          </Link>
        </div>
      </section>

      {groups.map((group) => (
        <section key={group.name} style={{ marginBottom: 26 }}>
          <h2 style={{ fontSize: 14, marginBottom: 10, color: "var(--color-text-secondary)" }}>
            {group.name}
          </h2>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
              gap: 10,
            }}
          >
            {group.items.map((c) => (
              <Link
                key={c.slug}
                href={`/c/${c.slug}`}
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "center",
                  padding: "12px 14px",
                  border: "var(--border)",
                  borderRadius: 8,
                }}
              >
                <span
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 7,
                    background: safeColor(c.color),
                    color: "#fff",
                    display: "grid",
                    placeItems: "center",
                    fontSize: 13,
                    flex: "0 0 auto",
                  }}
                >
                  {c.prefix}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <b style={{ display: "block", fontSize: 13, fontWeight: 500 }}>{c.name}</b>
                  <span className="dim" style={{ fontSize: 11, letterSpacing: 0 }}>
                    {c.post_count} 条 · {c.description || "实时更新"}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
