import type { Metadata } from "next";
import Link from "next/link";
import CopyButton from "@/components/copy-button";
import { dateOnly } from "@/lib/format";
import { renderContent } from "@/lib/html";
import { getActivitiesWithState } from "@/lib/queries";
import { safeColor, safeExternalHref } from "@/lib/safe-url";
import type { Activity } from "@/lib/types";

export const metadata: Metadata = {
  title: "红包活动",
  description:
    "线报局红包活动聚合：京东超级红包、淘宝超级红包、拼多多百亿补贴等活动入口与口令，含玩法路径与加码时间，实时更新，失效可反馈。",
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

/**
 * 一条活动 = 标题 + 时间 + 正文 + 可选口令。
 *
 * 正文只存纯文本、渲染走 renderContent（转义 + 白名单链接），不存 HTML：
 * 活动正文是运营手填的，任何「存 HTML 再 dangerouslySetInnerHTML」都是自找 XSS。
 */
function ActivityCard({ activity, ended }: { activity: Activity; ended?: boolean }) {
  const href = safeExternalHref(activity.url);

  return (
    <article
      className="panel"
      style={{ padding: "16px 18px", marginBottom: 14, opacity: ended ? 0.72 : 1 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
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

        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: 0.5 }}>
          {activity.title}
        </h2>

        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {activity.platform}
          {" · "}
          {dateOnly(activity.start_at)} 至 {dateOnly(activity.end_at)}
        </span>

        {ended ? (
          <span
            style={{
              fontSize: 12,
              padding: "1px 6px",
              borderRadius: 4,
              border: "1px solid var(--line-strong)",
              color: "var(--color-text-tertiary)",
            }}
          >
            已结束
          </span>
        ) : null}
      </div>

      {activity.content ? (
        <div
          className="post-body"
          dangerouslySetInnerHTML={{ __html: renderContent(activity.content) }}
        />
      ) : null}

      {activity.code ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4 }}>
          <code
            style={{
              flex: 1,
              minWidth: 0,
              padding: "6px 10px",
              borderRadius: 6,
              background: "var(--bg-code)",
              color: "#c5c8c6",
              fontFamily: "var(--font-mono)",
              fontSize: 13,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
            }}
          >
            {activity.code}
          </code>
          <CopyButton text={activity.code} label="复制口令" />
        </div>
      ) : null}

      {href && !ended ? (
        <a
          className="btn btn-primary"
          href={href}
          target="_blank"
          rel="nofollow sponsored noopener noreferrer"
          style={{ display: "inline-block", marginTop: 12 }}
        >
          去参与
        </a>
      ) : null}
    </article>
  );
}

export default async function HuodongPage({
  searchParams,
}: {
  searchParams: Promise<{ cat?: string }>;
}) {
  const params = await searchParams;
  const cat = toCat(params.cat);
  const { live, ended } = await getActivitiesWithState();

  const pick = (rows: Activity[]) =>
    cat === "index" ? rows : rows.filter((activity) => matchCat(activity, cat));
  const liveRows = pick(live);
  const endedRows = pick(ended);

  return (
    <>
      <h1 className="sr-only">红包活动</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        红包活动
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          京东 / 淘宝 / 拼多多 红包与补贴入口，含口令与玩法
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

      {liveRows.map((activity) => (
        <ActivityCard key={activity.id} activity={activity} />
      ))}

      {/* 空态给出「怎么用」，而不是一句"暂无活动"：活动是按平台分类放的，
          当前分类没有内容不代表整页没内容。 */}
      {liveRows.length === 0 ? (
        <div className="empty">
          暂无进行中的活动，可切换上方分类查看，或到{" "}
          <Link href="/feedback" style={{ color: "inherit", textDecoration: "underline" }}>
            留言反馈
          </Link>{" "}
          告诉我们你想要的平台。
        </div>
      ) : null}

      {endedRows.length > 0 ? (
        <>
          <div className="section-title" style={{ marginTop: 18 }}>
            已结束
            <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
              仅作存档，入口可能已失效
            </span>
          </div>
          {endedRows.map((activity) => (
            <ActivityCard key={activity.id} activity={activity} ended />
          ))}
        </>
      ) : null}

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
