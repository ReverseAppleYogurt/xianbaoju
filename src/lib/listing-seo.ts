/**
 * 列表页 SEO 元数据生成（纯函数，单一真值源）。
 *
 * 首页与频道页的 canonical / robots / RSS alternates 口径统一收口在这里，避免
 * 「新增筛选参数忘记 noindex」「页面级 alternates 覆盖根布局导致 RSS 发现链接丢失」
 * 两类问题在两处各自漂移。只依赖纯数据与类型，可被 node --experimental-strip-types 直接单测。
 *
 * 索引口径：
 * - 仅 page（或无筛选的品类落地页）：自引用 canonical、可索引；page > INDEXABLE_PAGE_LIMIT 时 noindex,follow；
 * - 首页仅合法 category 且无其他筛选/排序参数：独立标题/描述、canonical /?category=<key>、可索引；
 * - 任一其他筛选/排序参数（含频道页 ?category、组合参数）：noindex,follow，canonical 回收到干净页；
 * - 频道 post_count === 0：noindex,follow（空列表对搜索无价值）。
 * - 所有分支补回 application/rss+xml（Next 16 页面级 alternates 会整对象替换根布局声明）。
 */
import type { Metadata } from "next";
import { INDEXABLE_PAGE_LIMIT, LIST_POSTS_MAX_PAGE } from "./paging.ts";
import {
  CATEGORY_SEO,
  POST_CATEGORIES,
  normalizeCategory,
  type CategoryKey,
} from "./post-categories.ts";
import { SITE_CORE_KEYWORDS, pageKeywords } from "./seo-keywords.ts";

/** 首页/频道页完整 query 形状（兼容 Next 16 的 string | string[]） */
export type ListingSearchParams = {
  page?: string | string[];
  category?: string | string[];
  platform?: string | string[];
  minPrice?: string | string[];
  maxPrice?: string | string[];
  dateFrom?: string | string[];
  dateTo?: string | string[];
  coupon?: string | string[];
  hideAds?: string | string[];
  showExpired?: string | string[];
  hideDuplicates?: string | string[];
  sort?: string | string[];
  q?: string | string[];
  sub?: string | string[];
  unsub?: string | string[];
  [key: string]: string | string[] | undefined;
};

export type ListingSeoInput = {
  kind: "home" | "channel";
  /** 频道页必填，用于 canonical 与频道 RSS */
  slug?: string;
  channelName?: string;
  channelDescription?: string;
  /** 频道页文章数；0 时 noindex */
  postCount?: number;
  searchParams?: ListingSearchParams;
};

const HOME_TITLE = "线报局 - 实时线报 · 好价羊毛一网打尽";
const HOME_DESCRIPTION =
  "线报局实时聚合全网电商活动、红包、好价与羊毛线报，按频道与热度整理，支持 Bark / ntfy / 钉钉 / 飞书 推送，站内持续更新。";

/** page 之外的所有已知筛选/排序/动作参数；出现任一非空值即视为非干净列表 URL */
const FILTER_PARAM_KEYS = [
  "category",
  "platform",
  "minPrice",
  "maxPrice",
  "dateFrom",
  "dateTo",
  "coupon",
  "hideAds",
  "showExpired",
  "hideDuplicates",
  "sort",
  "q",
  "sub",
  "unsub",
] as const;

function firstValue(raw: string | string[] | undefined): string {
  if (Array.isArray(raw)) return typeof raw[0] === "string" ? raw[0] : "";
  return typeof raw === "string" ? raw : "";
}

/** 生成列表页 Metadata；无副作用，不读 env/DB/headers */
export function buildListingSeo(input: ListingSeoInput): Metadata {
  const sp = input.searchParams ?? {};
  const page = Math.min(
    Math.max(1, Math.floor(Number(firstValue(sp.page) || "1")) || 1),
    LIST_POSTS_MAX_PAGE
  );
  const extraKeys = FILTER_PARAM_KEYS.filter((key) => firstValue(sp[key]).trim() !== "");
  const categoryKey = normalizeCategory(firstValue(sp.category));
  const categoryLanding =
    input.kind === "home" &&
    extraKeys.length === 1 &&
    extraKeys[0] === "category" &&
    categoryKey !== "";
  const hasExtraFilters = extraKeys.length > 0 && !categoryLanding;

  const base = input.kind === "channel" ? `/c/${encodeURIComponent(input.slug ?? "")}` : "/";
  const pageQuery = page > 1 ? `?page=${page}` : "";
  // 筛选页 canonical 回收到干净页：既避免参数组合制造重复可索引 URL，
  // 也不把未校验的用户输入拼进 canonical；
  // 仅 page 与品类落地页自引用（含页码）
  const canonical = categoryLanding
    ? `/?category=${categoryKey}${page > 1 ? `&page=${page}` : ""}`
    : hasExtraFilters
      ? base
      : `${base}${pageQuery}`;

  let title: Metadata["title"];
  let description: string;
  if (input.kind === "home" && categoryLanding) {
    const seo = CATEGORY_SEO[categoryKey as CategoryKey];
    title = { absolute: page > 1 ? `${seo.title}（第 ${page} 页）` : seo.title };
    description = seo.description;
  } else if (input.kind === "home") {
    title = {
      absolute: page > 1 ? `线报局 · 最新线报（第 ${page} 页）` : HOME_TITLE,
    };
    description = HOME_DESCRIPTION;
  } else {
    const name = input.channelName ?? "";
    title = page > 1 ? `${name}线报（第 ${page} 页）` : `${name}线报`;
    description = `${name}频道：${input.channelDescription || "实时更新线报"}。线报局实时聚合。`;
  }

  const indexable =
    !hasExtraFilters &&
    page <= INDEXABLE_PAGE_LIMIT &&
    (input.kind === "home" || Number(input.postCount ?? 0) > 0);

  const categoryLabel = categoryKey
    ? POST_CATEGORIES.find((c) => c.key === categoryKey)?.label
    : undefined;

  return {
    title,
    description,
    keywords: pageKeywords(
      input.kind === "channel" && input.channelName
        ? [
            input.channelName,
            `${input.channelName}优惠`,
            `${input.channelName}线报`,
            `${input.channelName}好价`,
          ]
        : undefined,
      categoryKey ? CATEGORY_SEO[categoryKey as CategoryKey]?.title : undefined,
      categoryLabel
        ? [categoryLabel, `${categoryLabel}优惠`, `${categoryLabel}线报`, `${categoryLabel}好价`]
        : undefined,
      SITE_CORE_KEYWORDS.slice(0, 30)
    ),
    robots: { index: indexable, follow: true },
    alternates: {
      canonical,
      // Next 16 元数据整对象替换：页面级 alternates 必须补回 RSS autodiscovery
      types: {
        "application/rss+xml":
          input.kind === "channel"
            ? `/c/${encodeURIComponent(input.slug ?? "")}/rss.xml`
            : "/rss.xml",
      },
    },
  };
}
