import type { Metadata } from "next";
import { Suspense, cache } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import CopyButton from "@/components/copy-button";
import PostGallery from "@/components/post-gallery";
import PostDwellTracker from "@/components/post-dwell-tracker";
import ShareBar from "@/components/share-bar";
import PostShareExtras from "@/components/post-share-extras";
import TbMaterialPicks from "@/components/tb-material-picks";
import { getComments, getPost, getRelated, isFavorited, markRead, rankPosts } from "@/lib/queries";
import { describeInvalidReason, isPostInvalid } from "@/lib/post-validity-display";
import { findSimilarPosts } from "@/lib/similar-posts";
import { renderContent } from "@/lib/html";
import { renderCommentContent } from "@/lib/comment-render";
import {
  dedupeCtaByLabel,
  expandTarget,
  partitionCtaLinks,
  shouldShowPromotionTag,
  stripExpandPlaceholder,
} from "@/lib/post-cta";
import { defaultMaterialSlot } from "@/lib/tb-material-keyword";
import { imgProxyUrl } from "@/lib/img-proxy";
import { money, relativeTime, shortStamp } from "@/lib/format";
import { currentUser } from "@/lib/user-auth";
import { isStorableImage } from "@/lib/post-images";
import { safeColor, safeExternalHref } from "@/lib/safe-url";
import { postImageAlt } from "@/lib/post-facts";
import {
  SITE_NAME,
  SITE_URL as RAW_SITE_URL,
  commentJsonLd,
  describePost,
  isoDay,
  jsonLdSafe,
  normalizeSite,
} from "@/lib/seo-geo";
import { SITE_CORE_KEYWORDS, pageKeywords } from "@/lib/seo-keywords";
import { toggleFavoriteAction } from "./actions";
import CommentForm from "./comment-form";
import { IconComment, IconExternal, IconFolder } from "@/components/icons";

export const dynamic = "force-dynamic";

/** 站点绝对地址与默认 OG 位图（与根布局口径一致，避免尾斜杠拼出 //opengraph-image） */
const SITE_URL = normalizeSite(RAW_SITE_URL);
const SITE_ORIGIN = normalizeSite(SITE_URL);
const SITE_OG_IMAGE = `${SITE_ORIGIN}/opengraph-image`;

/** generateMetadata 与页面在同一请求内共用一次查询，详情页不再查两遍 getPost */
const getPostOnce = cache((id: number) => getPost(id));

/**
 * metadata 与 JSON-LD 共用一套绝对化规则。
 * 手写字符串拼接会把 //host/x 变成「本站的 //host/x 路径」、把 img/a.jpg 拼成缺斜杠的 URL。
 */
function absoluteImage(url: string): string {
  if (!url) return "";
  try {
    const u = new URL(url, SITE_URL);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "";
  } catch {
    return "";
  }
}

/** /p/abc 之类非法 id 直接判 404，避免把 NaN 绑进 SQL */
function parsePostId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const postId = parsePostId(id);
  // 必须在 metadata 阶段就 404：页面是 force-dynamic 的流式渲染，
  // 一旦开始 flush，HTTP 状态码已经发出，之后再调 notFound() 只会换 UI 而状态码仍是 200。
  if (!postId) notFound();
  const post = await getPostOnce(postId);
  if (!post) {
    // 软 404：流式渲染下状态码已发 200，metadata 里的 notFound() 改不了它。
    // 至少让搜索引擎不要收录（页面组件仍会 notFound() 渲染 404 UI）。
    return { title: "线报不存在", robots: { index: false, follow: false } };
  }
  // og:image 由社交平台服务端抓取：裸外链图床有防盗链会 403，
  // 合规首图统一经同源签名代理 /api/img 输出绝对地址；无合规图回退站点 PNG 位图。
  const rawImage = absoluteImage(post.images[0]?.url || post.image);
  const image = isStorableImage(rawImage)
    ? `${SITE_ORIGIN}${imgProxyUrl(rawImage)}`
    : SITE_OG_IMAGE;
  // 结构化摘要：频道+平台+券后价+来源，替代正文碎片（提升搜索摘要相关性与 CTR）
  const description = describePost({
    title: post.title,
    content: post.content,
    channelName: post.channel_name,
    platform: post.platform,
    price: post.price,
    coupon: post.coupon,
    sourceName: post.source_name,
    publishedAt: post.published_at,
  });
  const day = isoDay(post.published_at);
  return {
    title: post.title,
    description,
    keywords: pageKeywords(
      SITE_CORE_KEYWORDS.slice(0, 16),
      post.channel_name,
      post.platform,
      post.title,
      "线报",
      "羊毛",
      "优惠",
      "好价",
      "评论内容",
      "发布时间"
    ).slice(0, 40),
    // Next 16 的 alternates 是整对象替换：补回根布局的 RSS autodiscovery，
    // 否则详情页丢 /rss.xml 发现链接（docs/BUG经验录.md:484 同类坑）
    alternates: {
      canonical: `/p/${post.id}`,
      types: {
        "application/rss+xml": "/rss.xml",
        "text/markdown": `/p/${post.id}.md`,
        "application/json": `/p/${post.id}.facts.json`,
      },
    },
    // 失效/过期帖仍返回 200 正文，必须在 metadata 阶段给 noindex,follow 避免继续被收录
    ...(isPostInvalid(post) ? { robots: { index: false, follow: true } } : {}),
    openGraph: {
      type: "article",
      title: post.title,
      description,
      url: `/p/${post.id}`,
      siteName: SITE_NAME,
      locale: "zh_CN",
      publishedTime: day,
      modifiedTime: day,
      images: [image],
    },
    // 页面级 twitter 是整对象替换根布局那份，card/title/description/images 必须写全，
    // 否则分享卡片只剩图片、丢标题与描述
    twitter: {
      card: "summary_large_image",
      title: post.title,
      description,
      images: [image],
    },
  };
}

export default async function PostPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ hideAds?: string | string[] }>;
}) {
  const [{ id }, sp] = await Promise.all([
    params,
    searchParams ?? Promise.resolve<{ hideAds?: string | string[] }>({}),
  ]);
  const postId = parsePostId(id);
  if (!postId) notFound();
  const post = await getPostOnce(postId);
  if (!post) notFound();
  const hideAdsRaw = Array.isArray(sp?.hideAds) ? sp.hideAds[0] : sp?.hideAds;
  const hideAds = hideAdsRaw === "1";
  // 详情页物料位固定用默认白名单品类与固定推广词，不读取正文/搜索词/URL 参数
  const materialSlot = defaultMaterialSlot();

  // 生产 CSP 用 nonce 放行内联 JSON-LD；开发环境没有 CSP，取不到也不影响
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  // 上游帖子的原文链接：只放行 https 且通过外链白名单的域名
  const originalHref = safeExternalHref(post.source_url);
  const galleryImages = post.images
    .filter((image) => isStorableImage(image.url))
    .map((image) => ({ ...image, url: imgProxyUrl(image.url) }));
  const galleryAlts = galleryImages.map((_, i) =>
    postImageAlt(post.title, i + 1, galleryImages.length, post.platform)
  );

  const [comments, related, ranked, similar] = await Promise.all([
    getComments(post.id),
    getRelated(post.id, post.channel_id),
    // 跨频道热门（近 6h），提升单次会话的浏览深度；rankPosts 自带 15s 缓存
    rankPosts("6h").catch(() => []),
    findSimilarPosts(post.id, post.title, post.price),
  ]);
  // 排除当前帖自身，最多 6 条「热帖榜」
  const hot = ranked.filter((r) => r.id !== post.id).slice(0, 6);

  const user = await currentUser();
  if (user) {
    // 足迹是附加能力：持久化失败不能让详情页正文 500
    await markRead(user.id, post.id).catch(() => undefined);
  }
  const favorited = user ? await isFavorited(user.id, post.id) : false;
  // 主按钮只给可结算链接（provider 非空/商品页）；聚合站与微博原文降级为文末「原文」入口
  const { primary, source } = partitionCtaLinks(post.links);
  // 同 provider + 同展示文案的多条推广链只留首条，避免按钮区出现多个一模一样的按钮
  const dedupedPrimary = dedupeCtaByLabel(primary);
  const link = dedupedPrimary[0];
  const sourceLink = source[0];
  const bodyContent = stripExpandPlaceholder(post.content);
  // 无主 CTA 时「展开全文」只能落在原文上，仍走 /go 归因与安全闸门
  const expand = expandTarget(primary.length ? primary : source, post.content);
  const postUrl = `${SITE_ORIGIN}/p/${post.id}`;
  const invalidReason = isPostInvalid(post) ? describeInvalidReason(post) : "";
  const leadImage = post.images[0]?.url || post.image;
  const imageUrl = absoluteImage(leadImage);
  // Article.image 同样走 /api/img 代理的绝对地址，无合规图时回退站点 OG 位图
  const jsonLdImages = [...post.images.map((i) => absoluteImage(i.url)), imageUrl]
    .filter((u) => isStorableImage(u))
    .filter((u, i, arr) => arr.indexOf(u) === i)
    .map((u) => `${SITE_ORIGIN}${imgProxyUrl(u)}`);
  if (!jsonLdImages.length) jsonLdImages.push(SITE_OG_IMAGE);
  const jsonLdDescription = describePost({
    title: post.title,
    content: post.content,
    channelName: post.channel_name,
    platform: post.platform,
    price: post.price,
    coupon: post.coupon,
    sourceName: post.source_name,
    publishedAt: post.published_at,
  });

  // 结构化数据里只放「本站确实掌握的事实」：
  // - 用 Article（而不是 NewsArticle）：本站是聚合站，不属新闻源，NewsArticle 有额外准入语义；
  // - 不写 brand / offers：Article 没有这两个属性，缺 SKU/库存/卖家时写 Offer 属无效结构化数据；
  //   价格改放 about 的 Thing 名称里，人可见、机器可读，且不冒充商品页。
  const jsonLdAbout = [
    ...(post.channel_name ? [{ "@type": "Thing", name: post.channel_name }] : []),
    ...(post.platform ? [{ "@type": "Thing", name: post.platform }] : []),
    ...(post.price !== null && post.price !== undefined
      ? [{ "@type": "Thing", name: `券后价 ¥${post.price}` }]
      : []),
  ];

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "Article",
      "@id": postUrl,
      headline: post.title,
      description: jsonLdDescription,
      datePublished: isoDay(post.published_at),
      dateModified: isoDay(post.published_at),
      inLanguage: "zh-CN",
      articleSection: post.channel_name,
      isAccessibleForFree: true,
      ...(jsonLdAbout.length ? { about: jsonLdAbout } : {}),
      keywords: pageKeywords(
        SITE_CORE_KEYWORDS.slice(0, 16),
        post.channel_name,
        post.platform,
        post.price ? "好价" : undefined,
        comments.length ? "评论内容" : undefined,
        "线报",
        "羊毛",
        "优惠",
        "发布时间"
      ).join(","),
      commentCount: comments.length,
      author: { "@type": "Organization", "@id": `${SITE_ORIGIN}/#organization`, name: SITE_NAME },
      publisher: { "@type": "Organization", "@id": `${SITE_ORIGIN}/#organization` },
      isPartOf: { "@type": "WebSite", "@id": `${SITE_ORIGIN}/#website` },
      image: jsonLdImages,
      mainEntityOfPage: { "@type": "WebPage", "@id": postUrl },
      // 内容是聚合而来：用 isBasedOn 指向原文，比把第三方内容声称为本站原创更准确
      ...(originalHref ? { isBasedOn: originalHref } : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "首页", item: `${SITE_ORIGIN}/` },
        {
          "@type": "ListItem",
          position: 2,
          name: post.channel_name,
          item: `${SITE_ORIGIN}/c/${post.channel_slug}`,
        },
        { "@type": "ListItem", position: 3, name: post.title, item: postUrl },
      ],
    },
    ...commentJsonLd(SITE_ORIGIN, post.id, comments),
  ];

  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: jsonLdSafe(jsonLd) }}
      />

      <div className="crumbs">
        <Link href="/">首页</Link>
        <span>/</span>
        <Link href={`/c/${post.channel_slug}`}>{post.channel_name}</Link>
        <span>/</span>
        <span>正文</span>
      </div>

      <article>
        <header className="post-head">
          <h1 className="post-title">{post.title}</h1>
          <div className="post-meta">
            <span>
              <b className="prefix" style={{ color: safeColor(post.channel_color) }}>
                {post.channel_prefix}
              </b>
              {post.channel_name}
            </span>
            <time dateTime={post.published_at} title={shortStamp(post.published_at)}>
              {relativeTime(post.published_at)}
            </time>
            {post.platform ? (
              <span className="tag tag-blue">
                <IconFolder /> &nbsp;{post.platform}
              </span>
            ) : null}
            {post.price !== null && post.price !== undefined ? (
              <span className="tag tag-price">￥{money(post.price)}</span>
            ) : null}
            {post.coupon ? <span className="tag tag-coupon">{post.coupon}</span> : null}
            <span className="tag">
              <IconComment /> &nbsp;{post.comment_count} 评论
            </span>
            <span
              className="dim"
              title={`干净点击 ${post.clicks_clean} 次，其中 ${post.clicks_monetized} 次跳转到我方推广链接`}
            >
              {post.clicks_monetized} 次有效转链
            </span>
            {post.author ? <span className="dim">作者：{post.author}</span> : null}
            {post.source_name ? <span className="dim">来源：{post.source_name}</span> : null}
            {originalHref ? (
              <a
                className="dim"
                href={originalHref}
                target="_blank"
                rel="nofollow noopener noreferrer"
              >
                原文 ↗
              </a>
            ) : null}
          </div>
        </header>

        <div
          className="post-body"
          dangerouslySetInnerHTML={{ __html: renderContent(bodyContent, post.id) }}
        />

        <PostGallery key={post.id} images={galleryImages} alt={post.title} alts={galleryAlts} />

        <PostDwellTracker key={post.id} postId={post.id} />
        <div className="post-actions">
          {invalidReason ? (
            <span className="tag tag-red" title={invalidReason}>
              自动识别：{invalidReason}
            </span>
          ) : null}
          {link ? (
            <>
              {link.is_broken ? <span className="tag tag-red">链接可能已失效</span> : null}
              <a
                className={`btn ${link.is_broken ? "btn-ghost" : "btn-primary"}`}
                href={`/go/${link.id}`}
                target="_blank"
                rel="nofollow sponsored noopener noreferrer"
              >
                <IconExternal /> {link.is_broken ? "仍要打开" : link.label || "打开活动页"}
              </a>
              {expand?.truncated && !link.is_broken ? (
                <a
                  className="btn btn-ghost"
                  href={expand.href}
                  target="_blank"
                  rel="nofollow noopener noreferrer"
                >
                  <IconExternal /> 展开全文 · 查看完整内容
                </a>
              ) : null}
              {/* 只有 provider 非空（我方联盟推广链）才标「推广」；干净商品页主 CTA 不标 */}
              {shouldShowPromotionTag(link.provider) ? <span className="tag">推广</span> : null}
            </>
          ) : null}
          {/* 没有可结算主 CTA 时，展开全文只能指向原文，降级成小字不再用按钮 */}
          {!link && expand?.truncated ? (
            <a
              className="dim"
              href={expand.href}
              target="_blank"
              rel="nofollow noopener noreferrer"
            >
              展开全文 · 查看原文 ↗
            </a>
          ) : null}
          {dedupedPrimary.slice(1).map((extra) => (
            <a
              key={extra.id}
              className="btn btn-ghost"
              href={`/go/${extra.id}`}
              target="_blank"
              rel="nofollow noopener noreferrer"
            >
              <IconExternal /> {extra.label || "打开活动页"}
            </a>
          ))}
          {!link ? <span className="dim">本条暂无直达链接，可复制标题到对应 App 搜索</span> : null}
          <CopyButton key={`post|${post.id}`} text={post.title} label="复制标题" />
          {/* 复制站内 /go：只有可结算主 CTA 才排到 primary[0]，走它才能保留我方归因；原链只在「原文」入口提供。 */}
          {link ? (
            <CopyButton
              key={`post|${post.id}`}
              text={`${SITE_URL}/go/${link.id}`}
              label="复制链接"
            />
          ) : null}
          <ShareBar
            key={`post|${post.id}`}
            title={post.title}
            url={postUrl}
            description={jsonLdDescription}
            utmMedium="post"
            className="share-bar-inline"
          />
          <PostShareExtras
            key={`post|${post.id}`}
            postId={post.id}
            title={post.title}
            url={postUrl}
          />
          <form action={toggleFavoriteAction}>
            <input type="hidden" name="postId" value={post.id} />
            <button className={`btn${favorited ? " btn-brand" : ""}`} type="submit">
              {favorited ? "★ 已收藏" : "☆ 收藏"}
            </button>
          </form>
          {/* 无主 CTA 且正文被截断时，上面的「展开全文」已经指向同一条原文，这里不再重复 */}
          {sourceLink && (link || !expand?.truncated) ? (
            <a
              className="dim"
              href={`/go/${sourceLink.id}`}
              target="_blank"
              rel="nofollow noopener noreferrer"
              title="来源站原文，非本站推广链接"
            >
              {sourceLink.label || "查看原文"} ↗
            </a>
          ) : null}
          <Link className="btn btn-ghost" href={`/feedback?post=${post.id}`} rel="nofollow">
            举报失效 / 反馈
          </Link>
          <Link className="btn btn-ghost" href={`/c/${post.channel_slug}`}>
            回到 {post.channel_name}
          </Link>
          <Link className="btn btn-ghost" href="/">
            回到首页
          </Link>
        </div>
      </article>

      {/* 「相关好物 · 广告」独立位：固定默认白名单品类词，不声称与正文同款；
          hideAds=1 或未配置 TB_MATERIAL_ENABLED 时组件返回 null（零请求零输出）；
          Suspense 隔离外部物料接口，慢请求不阻塞正文首屏 */}
      <Suspense fallback={null}>
        <TbMaterialPicks
          keyword={materialSlot.keyword}
          category={materialSlot.category}
          hideAds={hideAds}
          limit={4}
          rotationKey={`post:${post.id}`}
        />
      </Suspense>

      <section id="comments" style={{ paddingTop: 22 }}>
        <div className="section-title">评论（{comments.length}）</div>

        <CommentForm key={post.id} postId={post.id} />

        {comments.some((c) => c.source && c.source !== "site") ? (
          <p className="comment-source-note">
            部分评论来自原站讨论区，仅供参考；如涉侵权，可通过「留言反馈」要求下架。
          </p>
        ) : null}

        {comments.length === 0 ? (
          <div className="empty" style={{ padding: "30px 10px" }}>
            还没有评论，来抢第一条。
          </div>
        ) : (
          <div>
            {comments.map((c) => {
              const upstream = Boolean(c.source && c.source !== "site");
              return (
                <div
                  className={`comment${upstream ? " comment-upstream" : ""}`}
                  id={`comment-${c.id}`}
                  key={c.id}
                >
                  <div className="comment-avatar">{c.author.slice(-1)}</div>
                  <div className="comment-main">
                    <div className="comment-head">
                      <span>{c.author}</span>
                      <span>·</span>
                      <time dateTime={c.created_at}>{relativeTime(c.created_at)}</time>
                      {upstream ? <span className="tag tag-orange">原帖</span> : null}
                      {upstream && post.author && c.author === post.author ? (
                        <span className="tag tag-blue">楼主</span>
                      ) : null}
                    </div>
                    {c.quote ? <blockquote className="comment-quote">{c.quote}</blockquote> : null}
                    <div
                      className="comment-body"
                      dangerouslySetInnerHTML={{
                        __html: renderCommentContent(c.content, c.links),
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {related.length > 0 && (
        <section style={{ marginTop: 26 }}>
          <div className="section-title">同频道线报</div>
          <ul className="list">
            {related.map((r) => (
              <li key={r.id}>
                <Link href={`/p/${r.id}`}>
                  <span className="item-title">
                    <b className="prefix" style={{ color: safeColor(r.channel_color) }}>
                      {r.channel_prefix}
                    </b>
                    {r.title}
                  </span>
                  <div className="item-meta">
                    <time dateTime={r.published_at}>{shortStamp(r.published_at)}</time>
                    <span className="meta-icon">
                      <IconComment />
                      {r.comment_count}
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {similar.length > 0 && (
        <section className="panel similar-panel" style={{ marginTop: 26 }}>
          <div className="panel-head">
            <span className="share-panel-title">相似线报</span>
          </div>
          <ul className="list">
            {similar.map((s) => (
              <li key={s.id}>
                <Link href={`/p/${s.id}`}>
                  <span className="item-title">{s.title}</span>
                  <span className="item-stale">相似 {Math.round(s.score * 100)}%</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {hot.length > 0 && (
        <section style={{ marginTop: 26 }}>
          <div className="section-title">
            热帖榜（近 6 小时）
            <Link
              href="/rank/6h"
              className="dim"
              style={{ marginLeft: 8, fontSize: 12, fontWeight: "normal" }}
            >
              查看完整排行
            </Link>
          </div>
          <ul className="list">
            {hot.map((r) => (
              <li key={r.id}>
                <Link href={`/p/${r.id}`}>
                  <span className="item-title">
                    <b className="prefix" style={{ color: safeColor(r.channel_color) }}>
                      {r.channel_prefix}
                    </b>
                    {r.title}
                  </span>
                  <div className="item-meta">
                    <span className="platform">热度 {r.hot}</span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section style={{ marginTop: 26 }}>
        <div className="notice">
          每天上万条线报看不完？<Link href="/subscribe">订阅每日精选</Link>
          ，每天一封，只发最多人点开的 8 条，随时可退订。也可以用
          <a href="/rss.xml">RSS</a> 放进阅读器。
        </div>
      </section>
    </>
  );
}
