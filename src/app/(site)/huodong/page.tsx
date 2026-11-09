import type { Metadata } from "next";
import Link from "next/link";
import { dateOnly } from "@/lib/format";
import { getActivities } from "@/lib/queries";
import { safeColor, safeExternalHref } from "@/lib/safe-url";
import type { Activity } from "@/lib/types";

export const metadata: Metadata = {
  title: "红包活动",
  description:
    "线报局红包活动聚合：京东超级红包、淘宝超级红包、拼多多百亿补贴等活动入口实时更新，失效可反馈。",
  alternates: { canonical: "/huodong" },
};

export const dynamic = "force-dynamic";

type Cat = "index" | "jd" | "taobao" | "pdd";

const CATS: { key: Cat; label: string }[] = [
  { key: "index", label: "全部" },
  { key: "jd", label: "京东" },
  { key: "taobao", label: "淘宝" },
  { key: "pdd", label: "拼多多" },
];

/**
 * 平台判断走宽松关键词匹配：platform 字段里含中文名、站点缩写或域名都算命中，
 * 线上数据可能是「京东」「JD」「jd.com」等写法，不做精确相等。
 */
const PLATFORM_KEYWORDS: Record<Exclude<Cat, "index">, string[]> = {
  jd: ["京", "jd"],
  taobao: ["淘", "tb", "taobao", "天猫", "tmall"],
  pdd: ["拼", "pdd", "百亿补贴"],
};

/** 非法/缺失的 cat 一律回落到「全部」，避免手改 URL 后空白页 */
function toCat(raw: string | undefined): Cat {
  return CATS.find((c) => c.key === raw)?.key ?? "index";
}

function matchCat(activity: Activity, cat: Exclude<Cat, "index">): boolean {
  const platform = activity.platform.toLowerCase();
  return PLATFORM_KEYWORDS[cat].some((keyword) => platform.includes(keyword));
}

export default async function HuodongPage({
  searchParams,
}: {
  searchParams: Promise<{ cat?: string }>;
}) {
  const params = await searchParams;
  const cat = toCat(params.cat);
  const activities = await getActivities();

  // getActivities() 只返回「当前有效」的活动（SQL 已按 start_at/end_at 过滤），
  // 所以这里不需要再判断过期：原来的 expired 分支恒为 false（死代码），
  // 而在 render 期间调 Date.now() 还会触发 react-hooks/purity。
  const rows = cat === "index" ? activities : activities.filter((a) => matchCat(a, cat));

  return (
    <>
      <h1 className="sr-only">红包活动</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        红包活动
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          京东 / 淘宝 / 拼多多 红包与补贴入口，实时更新
        </span>
      </div>

      <nav className="tabs" aria-label="活动平台" style={{ marginLeft: 0, marginBottom: 14 }}>
        {CATS.map((c) => (
          <Link
            key={c.key}
            className={`tab${cat === c.key ? " active" : ""}`}
            href={`/huodong?cat=${c.key}`}
            aria-current={cat === c.key ? "page" : undefined}
          >
            {c.label}
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <div className="empty">暂无活动，稍后再来看看</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {rows.map((activity) => (
            <article
              key={activity.id}
              className="panel"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: "14px 16px",
              }}
            >
              <span
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 10,
                  background: safeColor(activity.color),
                  color: "#fff",
                  display: "grid",
                  placeItems: "center",
                  fontSize: 14,
                  fontWeight: 500,
                  flex: "0 0 auto",
                }}
              >
                {activity.platform.slice(0, 1) || "活"}
              </span>

              <div style={{ flex: 1, minWidth: 0 }}>
                <b style={{ display: "block", fontSize: 14, fontWeight: 500, marginBottom: 4 }}>
                  {activity.title}
                </b>
                <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
                  {activity.platform}
                  {" · "}
                  {dateOnly(activity.start_at)} 至 {dateOnly(activity.end_at)}
                </span>
              </div>

              <a
                className="btn btn-primary"
                href={safeExternalHref(activity.url) ?? "#"}
                target="_blank"
                rel="nofollow noopener noreferrer"
                style={{ flex: "0 0 auto" }}
              >
                去参与
              </a>
            </article>
          ))}
        </div>
      )}

      <div className="notice" style={{ marginTop: 18 }}>
        本页活动信息实时更新，以上线时间为准；下单前请先领券再叠加优惠。若遇到链接失效或活动提前结束，欢迎到{" "}
        <Link href="/about" style={{ color: "inherit", textDecoration: "underline" }}>
          关于与反馈
        </Link>{" "}
        告诉我们。
      </div>
    </>
  );
}
