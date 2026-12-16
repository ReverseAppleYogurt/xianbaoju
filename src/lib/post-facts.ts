import { describePost, isoDay, mdSafe, normalizeSite, plainSummary } from "./seo-geo.ts";
import { isStorableImage } from "./post-images.ts";
import { safeExternalHref } from "./safe-url.ts";

/**
 * 单帖事实块 / Markdown / facts.json 的单一真值（SEO-B / SR-7）。
 * 纯函数、不依赖 Next 或数据库，页面与路由都从这里取值，避免三处口径漂移。
 */
export interface PostFactImage {
  url: string;
  alt?: string;
  width?: number | null;
  height?: number | null;
}

export interface PostFactInput {
  id: number;
  title: string;
  content: string;
  channel_name?: string | null;
  channel_slug?: string | null;
  platform?: string | null;
  price?: number | string | null;
  coupon?: string | null;
  source_name?: string | null;
  source_url?: string | null;
  published_at?: string | null;
  images?: PostFactImage[];
  image?: string | null;
}

export interface PostFacts {
  schema_version: "1.0";
  id: number;
  title: string;
  description: string;
  published_date: string;
  channel: { name: string; url: string } | null;
  platform: string | null;
  price: { amount: number; currency: "CNY"; text: string; as_of: string } | null;
  coupon: string | null;
  source: { name: string | null; url: string | null };
  images: { url: string; alt: string }[];
  links: {
    canonical: string;
    markdown: string;
    facts: string;
    source: string | null;
  };
}

function priceAmount(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function buildPostFacts(post: PostFactInput, site: string): PostFacts {
  const root = normalizeSite(site);
  const id = Number(post.id);
  const title = mdSafe(post.title) || "未命名线报";
  const published = isoDay(post.published_at ?? "");
  const canonical = `${root}/p/${id}`;
  const amount = priceAmount(post.price);
  const imageUrls = (post.images ?? [])
    .map((image) => String(image?.url ?? "").trim())
    .filter((url) => isStorableImage(url));
  if (!imageUrls.length && post.image && isStorableImage(post.image)) {
    imageUrls.push(String(post.image).trim());
  }

  return {
    schema_version: "1.0",
    id,
    title,
    description: describePost(
      {
        title: post.title,
        content: post.content,
        channelName: post.channel_name,
        platform: post.platform,
        price: post.price,
        coupon: post.coupon,
        sourceName: post.source_name,
        publishedAt: post.published_at,
      },
      160
    ),
    published_date: published,
    channel: post.channel_name
      ? {
          name: mdSafe(post.channel_name),
          // 优先用真实频道 slug 生成 /c/<slug>；旧调用未传 slug 时退回频道名编码
          url: `${root}/c/${encodeURIComponent(
            mdSafe(post.channel_slug ?? "") || mdSafe(post.channel_name)
          )}`,
        }
      : null,
    platform: post.platform ? mdSafe(post.platform) : null,
    price: amount
      ? { amount, currency: "CNY", text: `券后价 ¥${String(amount)}`, as_of: published }
      : null,
    coupon: post.coupon ? mdSafe(post.coupon) : null,
    source: {
      name: post.source_name ? mdSafe(post.source_name) : null,
      url: safeExternalHref(post.source_url ?? ""),
    },
    images: imageUrls.map((url, i) => ({
      url: url,
      alt: postImageAlt(post.title, i + 1, imageUrls.length, post.platform),
    })),
    links: {
      canonical,
      markdown: `${canonical}.md`,
      facts: `${canonical}.facts.json`,
      source: safeExternalHref(post.source_url ?? ""),
    },
  };
}

/** 图集 alt：正文标题主体 + 序号，控制字符已剥离，长度受控 */
export function postImageAlt(
  title: string,
  index: number,
  total: number,
  platform?: string | null
): string {
  const base = mdSafe(title).slice(0, 96) || "线报";
  const suffix = ` · 配图 ${index}/${total}`;
  const withPlatform = platform ? ` · ${mdSafe(platform)}` : "";
  return `${base}${suffix}${withPlatform}`.slice(0, 160);
}

/** Markdown 正文：只保留干净文本段落，不输出站内跳转或 HTML */
export function postMarkdown(facts: PostFacts, content: string): string {
  const clean = plainSummary(content, 4000)
    .split(/\n{2,}/)
    .map((line) => line.replace(/^\s*[-*#>\d.]+\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 200)
    .join("\n\n");
  const line = (label: string, value: string) => `- ${label}: ${value || "未标注"}`;
  return [
    `# ${facts.title}`,
    "",
    line("标准链接", `<${facts.links.canonical}>`),
    line("Markdown", `<${facts.links.markdown}>`),
    line("事实 JSON", `<${facts.links.facts}>`),
    line("发布时间", facts.published_date),
    line("频道", facts.channel?.name ?? ""),
    line("平台", facts.platform ?? ""),
    line(
      "价格",
      facts.price
        ? `${facts.price.text}（${facts.price.currency} ${facts.price.amount}；截至 ${facts.price.as_of}）`
        : ""
    ),
    line("券/活动", facts.coupon ?? ""),
    line("来源", facts.source.name ?? ""),
    line("原文（第三方）", facts.links.source ? `<${facts.links.source}>` : ""),
    line("摘要", facts.description),
    "",
    "## 正文",
    "",
    clean,
    "",
    "## 图片",
    "",
    ...facts.images.map((image, i) => `${i + 1}. ![${image.alt}](<${image.url}>)`),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 与详情页 JSON-LD 保持同一 Article 语义：不写 Product/Offer/brand */
export function postFactsJsonLd(facts: PostFacts): Record<string, unknown>[] {
  const root = normalizeSite(facts.links.canonical.replace(/\/p\/\d+$/, ""));
  const about = [
    facts.channel?.name ? { "@type": "Thing", name: facts.channel.name } : null,
    facts.platform ? { "@type": "Thing", name: facts.platform } : null,
    facts.price ? { "@type": "Thing", name: facts.price.text } : null,
  ].filter(Boolean);
  return [
    {
      "@context": "https://schema.org",
      "@type": "Article",
      "@id": `${facts.links.canonical}#article`,
      headline: facts.title,
      description: facts.description,
      datePublished: facts.published_date,
      dateModified: facts.published_date,
      mainEntityOfPage: facts.links.canonical,
      url: facts.links.canonical,
      author: { "@type": "Organization", "@id": `${root}/#organization` },
      publisher: { "@type": "Organization", "@id": `${root}/#organization` },
      isPartOf: { "@type": "WebSite", "@id": `${root}/#website` },
      about,
      ...(facts.links.source ? { isBasedOn: facts.links.source } : {}),
    },
  ];
}

export function postFactsIndexEntry(facts: PostFacts) {
  return {
    id: facts.id,
    title: facts.title,
    published_date: facts.published_date,
    channel: facts.channel?.name ?? null,
    platform: facts.platform,
    price: facts.price?.text ?? null,
    links: facts.links,
  };
}
