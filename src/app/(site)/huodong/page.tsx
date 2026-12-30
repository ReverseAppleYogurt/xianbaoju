import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import CopyButton from "@/components/copy-button";
import { dateOnly } from "@/lib/format";
import { renderContent } from "@/lib/html";
import { getActivitiesWithState } from "@/lib/queries";
import { SITE_URL as RAW_SITE_URL, activityJsonLd, jsonLdSafe, normalizeSite } from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { safeColor, safeExternalHref } from "@/lib/safe-url";
import type { Activity } from "@/lib/types";

type HuodongSearchParams = { cat?: string | string[]; official?: string | string[] };

const SITE_ORIGIN = normalizeSite(RAW_SITE_URL);

const BASE_METADATA: Metadata = {
  title: "红包活动",
  description:
    "线报局红包活动聚合：京东超级红包、淘宝超级红包、拼多多百亿补贴等活动入口与口令，含玩法路径与加码时间、活动起止时间、口令与活动内容，实时更新，失效可反馈。",
  keywords: pageKeywords(
    SITE_CORE_KEYWORDS.slice(0, 24),
    "红包活动",
    "活动口令",
    "活动时间",
    "京东红包",
    "淘宝红包",
    "拼多多活动"
  ),
  alternates: { canonical: "/huodong" },
};

/**
 * 与 buildListingSeo 同口径：?cat=... / ?official=1 筛选变体内容高度重复，
 * 一律 noindex,follow 并把 canonical 回收到干净页 /huodong；干净页保持 index,follow。
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<HuodongSearchParams>;
}): Promise<Metadata> {
  const { cat, official } = await searchParams;
  const filtered = cat !== undefined || official !== undefined;
  return {
    ...BASE_METADATA,
    robots: filtered ? { index: false, follow: true } : { index: true, follow: true },
  };
}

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
function ActivityCard({ activity }: { activity: Activity }) {
  const href = safeExternalHref(activity.url);

  return (
    <article className="panel" style={{ padding: "16px 18px", marginBottom: 14 }}>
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
          <Link href={`/huodong/${activity.id}`}>{activity.title}</Link>
        </h2>

        {activity.official === 1 ? <span className="tag tag-blue">官方</span> : null}

        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          {activity.platform}
          {" · "}
          {dateOnly(activity.start_at)} 至 {dateOnly(activity.end_at)}
        </span>
      </div>

      {activity.content ? (
        <div
          className="post-body"
          dangerouslySetInnerHTML={{
            __html: renderContent(activity.content, undefined, { jumpJdShortWithoutPost: false }),
          }}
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

      {href ? (
        <a
          className="btn btn-primary"
          href={href}
          target="_blank"
          rel="nofollow sponsored noopener noreferrer"
          title="点击后将跳转到第三方活动页，请核对域名与活动规则"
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
  searchParams: Promise<HuodongSearchParams>;
}) {
  const params = await searchParams;
  const cat = toCat(Array.isArray(params.cat) ? params.cat[0] : params.cat);
  const officialOnly =
    (Array.isArray(params.official) ? params.official[0] : params.official) === "1";
  // 过期活动即时下线：查询层只返回进行中的活动，页面不再展示「已结束 / 存档」区。
  const { live } = await getActivitiesWithState();
  // 生产 CSP 用 nonce 放行内联 JSON-LD；与根布局同口径，放 body 流开头避免 head 内联脚本
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const eventJsonLd = live.slice(0, 10).map((a) => activityJsonLd(SITE_ORIGIN, a));

  const pick = (rows: Activity[]) =>
    cat === "index" ? rows : rows.filter((activity) => matchCat(activity, cat));
  const liveRows = pick(live).filter((activity) => !officialOnly || activity.official === 1);

  return (
    <>
      {eventJsonLd.length > 0 ? (
        <script
          type="application/ld+json"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: jsonLdSafe(eventJsonLd) }}
        />
      ) : null}
      <h1 className="sr-only">红包活动</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        红包活动
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          京东 / 淘宝 / 拼多多 红包与补贴入口，含口令与玩法
        </span>
      </div>

      <Link href="/" className="btn">
        返回首页
      </Link>

      <nav className="tabs" aria-label="活动筛选" style={{ marginLeft: 0, marginBottom: 14 }}>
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
        <Link
          className={`tab${officialOnly ? " active" : ""}`}
          href={`/huodong?cat=${cat}&official=1`}
          aria-current={officialOnly ? "page" : undefined}
        >
          官方
        </Link>
        {officialOnly ? (
          <Link className="tab" href={`/huodong?cat=${cat}`}>
            取消官方筛选
          </Link>
        ) : null}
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
