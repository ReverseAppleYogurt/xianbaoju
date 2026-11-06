import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import CopyButton from "@/components/copy-button";
import PostGallery from "@/components/post-gallery";
import ShareButton from "@/components/share-button";
import { getComments, getPost, getRelated, isFavorited } from "@/lib/queries";
import { excerpt, renderContent } from "@/lib/html";
import { money, relativeTime, shortStamp } from "@/lib/format";
import { currentUser } from "@/lib/user-auth";
import { addCommentAction, toggleFavoriteAction } from "./actions";
import { IconComment, IconExternal, IconFolder } from "@/components/icons";

export const dynamic = "force-dynamic";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

/** /p/abc 之类非法 id 直接判 404，避免把 NaN 绑进 SQL */
function parsePostId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * JSON.stringify 不转义 `<`，而标题来自抓取的外部站点：
 * 只要标题含 `</script>` 就能闭合标签并执行任意脚本（存储型 XSS）。
 */
function jsonLdSafe(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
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
  const post = await getPost(postId);
  // 格式合法但不存在的 id：middleware 拦不到（需要查库），流式渲染下状态码已发 200，
  // 至少禁止索引，避免「软 404」被当成有效页面收录。
  if (!post) return { title: "线报不存在", robots: { index: false, follow: false } };
  return {
    title: post.title,
    description: excerpt(post.content, 120),
    alternates: { canonical: `/p/${post.id}` },
    openGraph: { title: post.title, description: excerpt(post.content, 120), type: "article" },
  };
}

export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const postId = parsePostId(id);
  if (!postId) notFound();
  const post = await getPost(postId);
  if (!post) notFound();

  // 生产 CSP 用 nonce 放行内联 JSON-LD；开发环境没有 CSP，取不到也不影响
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  const [comments, related] = await Promise.all([
    getComments(post.id),
    getRelated(post.id, post.channel_id),
  ]);

  const user = await currentUser();
  const favorited = user ? await isFavorited(user.id, post.id) : false;
  const link = post.links[0];
  const postUrl = `${SITE_URL}/p/${post.id}`;
  const leadImage = post.images[0]?.url || post.image;
  const imageUrl = leadImage
    ? leadImage.startsWith("http")
      ? leadImage
      : `${SITE_URL}${leadImage.startsWith("/") ? "" : "/"}${leadImage}`
    : "";

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "Article",
      headline: post.title,
      datePublished: post.published_at.replace(" ", "T"),
      articleSection: post.channel_name,
      author: { "@type": "Organization", name: "线报局" },
      ...(post.images.length
        ? {
            image: post.images.map((i) =>
              i.url.startsWith("http") ? i.url : `${SITE_URL}${i.url}`
            ),
          }
        : imageUrl
          ? { image: [imageUrl] }
          : {}),
      mainEntityOfPage: { "@type": "WebPage", "@id": postUrl },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "首页", item: `${SITE_URL}/` },
        {
          "@type": "ListItem",
          position: 2,
          name: post.channel_name,
          item: `${SITE_URL}/c/${post.channel_slug}`,
        },
        { "@type": "ListItem", position: 3, name: post.title, item: postUrl },
      ],
    },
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
              <b className="prefix" style={{ color: post.channel_color }}>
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
            <span className="dim">{post.clicks} 次转链</span>
            {post.source_name ? <span className="dim">来源：{post.source_name}</span> : null}
          </div>
        </header>

        <PostGallery images={post.images} alt={post.title} />

        <div
          className="post-body"
          dangerouslySetInnerHTML={{ __html: renderContent(post.content) }}
        />

        <div className="post-actions">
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
              <span className="tag">推广</span>
            </>
          ) : null}
          <CopyButton text={post.title} label="复制标题" />
          {link ? <CopyButton text={link.target_url} label="复制链接" /> : null}
          <ShareButton title={post.title} url={postUrl} />
          <form action={toggleFavoriteAction}>
            <input type="hidden" name="postId" value={post.id} />
            <button className={`btn${favorited ? " btn-brand" : ""}`} type="submit">
              {favorited ? "★ 已收藏" : "☆ 收藏"}
            </button>
          </form>
          <Link className="btn btn-ghost" href={`/c/${post.channel_slug}`}>
            回到 {post.channel_name}
          </Link>
          <Link className="btn btn-ghost" href="/">
            回到首页
          </Link>
        </div>
      </article>

      <section style={{ paddingTop: 22 }}>
        <div className="section-title">评论（{comments.length}）</div>

        <form className="comment-form" action={addCommentAction}>
          <input type="hidden" name="postId" value={post.id} />
          <div className="name">
            <label className="sr-only" htmlFor="comment-author">
              昵称
            </label>
            <input id="comment-author" name="author" placeholder="昵称（可空）" maxLength={20} />
          </div>
          <div style={{ flex: 1 }}>
            <label className="sr-only" htmlFor="comment-content">
              评论内容
            </label>
            <textarea
              id="comment-content"
              name="content"
              placeholder="说点什么，比如：已上车 / 券没了 / 地区无货"
              required
              maxLength={500}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
              <button className="btn btn-primary" type="submit">
                发表评论
              </button>
            </div>
          </div>
        </form>

        {comments.length === 0 ? (
          <div className="empty" style={{ padding: "30px 10px" }}>
            还没有评论，来抢第一条。
          </div>
        ) : (
          <div>
            {comments.map((c) => (
              <div className="comment" key={c.id}>
                <div className="comment-avatar">{c.author.slice(-1)}</div>
                <div className="comment-main">
                  <div className="comment-head">
                    <span>{c.author}</span>
                    <span>·</span>
                    <time dateTime={c.created_at}>{relativeTime(c.created_at)}</time>
                  </div>
                  <div className="comment-body">{c.content}</div>
                </div>
              </div>
            ))}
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
                    <b className="prefix" style={{ color: r.channel_color }}>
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
    </>
  );
}
