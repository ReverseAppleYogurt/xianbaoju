import type { Metadata } from "next";
import { cache } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import CopyButton from "@/components/copy-button";
import { dateOnly } from "@/lib/format";
import { renderContent } from "@/lib/html";
import { getActivityById } from "@/lib/queries";
import {
  SITE_URL as RAW_SITE_URL,
  activityJsonLd,
  isoDay,
  jsonLdSafe,
  normalizeSite,
} from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS, describeActivity, pageKeywords } from "@/lib/seo-keywords";
import { safeColor, safeExternalHref } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

const SITE_ORIGIN = normalizeSite(RAW_SITE_URL);

/** metadata 与页面共用一次查询，避免详情页重复打库 */
const getActivityOnce = cache((id: number) => getActivityById(id));

/** 严格正整数解析，拒绝 0 / 负数 / 小数 / 科学计数法 */
function parseActivityId(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const activityId = parseActivityId(id);
  if (!activityId) notFound();
  const activity = await getActivityOnce(activityId);
  if (!activity) notFound();

  const title = `${activity.title} - 红包活动`;
  const description = describeActivity(activity);
  return {
    title,
    description,
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 20),
      activity.platform,
      "红包活动",
      "活动时间",
      "活动口令",
      activity.title
    ),
    // Next 16 的 alternates 是整对象替换：补回根布局的 RSS autodiscovery
    alternates: {
      canonical: `/huodong/${activity.id}`,
      types: { "application/rss+xml": "/rss.xml" },
    },
    // Next 16 整对象替换，字段写全
    openGraph: {
      type: "article",
      title,
      description,
      url: `/huodong/${activity.id}`,
      publishedTime: isoDay(activity.start_at),
      modifiedTime: isoDay(activity.end_at),
      siteName: "线报局",
      locale: "zh_CN",
      // Next 16 页面级 openGraph 整对象替换根布局：必须补回 og:image 与 alt
      images: [
        {
          url: "/opengraph-image",
          width: 1200,
          height: 630,
          alt: "线报局 · 实时线报 · 好价羊毛一网打尽",
        },
      ],
    },
    robots: { index: true, follow: true },
  };
}

export default async function ActivityDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const activityId = parseActivityId(id);
  if (!activityId) notFound();
  const activity = await getActivityOnce(activityId);
  if (!activity) notFound();

  // 生产 CSP 用 nonce 放行内联 JSON-LD；与根布局 / 活动列表页同口径
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const href = safeExternalHref(activity.url);

  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: jsonLdSafe(activityJsonLd(SITE_ORIGIN, activity)) }}
      />

      <div className="crumbs">
        <Link href="/">首页</Link>
        <span>/</span>
        <Link href="/huodong">红包活动</Link>
        <span>/</span>
        <span>{activity.title}</span>
      </div>

      <article className="panel" style={{ padding: "18px 20px" }}>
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
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>{activity.title}</h1>
          {activity.official === 1 ? <span className="tag tag-blue">官方</span> : null}
        </div>

        <div className="dim" style={{ fontSize: 13, marginTop: 10 }}>
          <span>{activity.platform}</span>
          {" · "}
          <time dateTime={activity.start_at}>
            {dateOnly(activity.start_at)} 至 {dateOnly(activity.end_at)}
          </time>
        </div>

        {activity.content ? (
          <div
            className="post-body"
            style={{ marginTop: 14 }}
            dangerouslySetInnerHTML={{
              __html: renderContent(activity.content, undefined, { jumpJdShortWithoutPost: false }),
            }}
          />
        ) : null}

        {activity.code ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 14 }}>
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
          <div style={{ marginTop: 14 }}>
            <a
              className="btn btn-primary"
              href={href}
              target="_blank"
              rel="nofollow sponsored noopener noreferrer"
              title="点击后将跳转到第三方活动页，请核对域名与活动规则"
            >
              去参与
            </a>
          </div>
        ) : null}
      </article>

      <div style={{ marginTop: 16 }}>
        <Link className="btn" href="/huodong">
          返回红包活动
        </Link>
      </div>
    </>
  );
}
