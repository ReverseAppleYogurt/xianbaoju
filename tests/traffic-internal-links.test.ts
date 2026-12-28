/**
 * 站内链接回访链契约：纯源码文本断言（零 DB / 零网络）。
 * 覆盖 Feed 与三个排行页的站内 /p/ 详情链接、站外新窗链接、
 * Feed 频道名 /c/{slug} 链接（禁止嵌套 <a>）以及 /feedback?post= 的 nofollow。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { toFeedItems } from "../src/lib/feed-items.ts";
import type { FeedPost } from "../src/lib/types.ts";

const ROOT = resolve(import.meta.dirname, "..");
const FEED = "src/components/feed.tsx";
const SOURCES = [
  FEED,
  "src/app/(site)/rank/[window]/page.tsx",
  "src/app/(site)/deal-rank/page.tsx",
  "src/app/(site)/low-price/page.tsx",
  "src/components/ranking.tsx",
];
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

/** 提取 JSX 开标签全文，跳过引号与花括号内的 `>`（如箭头函数 `=>`） */
function openingTags(src: string, tagName: string): string[] {
  const tags: string[] = [];
  const re = new RegExp(`<${tagName}(?=[\\s/>])`, "g");
  for (const match of src.matchAll(re)) {
    const start = match.index ?? 0;
    let i = start + tagName.length + 1;
    let quote = "";
    let brace = 0;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        brace += 1;
      } else if (ch === "}") {
        brace = Math.max(0, brace - 1);
      } else if (ch === ">" && brace === 0) {
        tags.push(src.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

const detailLinks = (src: string) =>
  openingTags(src, "Link").filter((tag) => /href=\{`\/p\//.test(tag));

test("五个列表/排行文件的站内 /p/ 详情链接不使用 target=_blank", () => {
  for (const rel of SOURCES) {
    const src = readSrc(rel);
    const links = detailLinks(src);
    assert.ok(links.length >= 1, `${rel} 缺少站内 /p/ 详情链接`);
    for (const tag of links) {
      assert.ok(!/target=["']_blank["']/.test(tag), `${rel} 站内详情链接不得新窗：${tag}`);
    }
  }
});

test("站外链接继续保持新窗口打开并带 noopener 安全属性", () => {
  const external = SOURCES.flatMap((rel) =>
    openingTags(readSrc(rel), "a").filter((tag) => /href=/.test(tag))
  );
  assert.ok(external.length >= 1, "列表/排行文件应保留站外链接");
  for (const tag of external) {
    assert.match(tag, /target="_blank"/, `站外链接必须新窗：${tag}`);
    assert.match(tag, /rel="[^"]*\bnoopener\b[^"]*"/, `站外链接必须带 noopener：${tag}`);
  }
  const feed = readSrc(FEED);
  assert.match(feed, /href=\{safeExternalHref\(ad\.url\) \?\? "#"\}/);
  assert.match(
    feed,
    /<a\s+href=\{safeExternalHref\(ad\.url\) \?\? "#"\}\s+target="_blank"\s+rel="nofollow noopener sponsored"/
  );
});

test("Feed 频道名在 .item-meta 中链向 /c/{slug}，且不在任何主 <a> 内嵌套", () => {
  const feed = readSrc(FEED);
  const main = detailLinks(feed);
  assert.equal(main.length, 1, "Feed 主详情链接应唯一");
  assert.match(main[0], /onClick=\{\(\) => markRead\(p\.id\)\}/);

  const mainStart = feed.indexOf(main[0]);
  const mainEnd = feed.indexOf("</Link>", mainStart);
  assert.ok(mainEnd > mainStart, "主详情链接必须闭合");
  const mainChildren = feed.slice(mainStart + main[0].length, mainEnd);
  assert.ok(!/<Link\b[\s/>]/.test(mainChildren), "主详情链接内不得嵌套 <Link>");
  assert.ok(!/<a\b[\s/>]/.test(mainChildren), "主详情链接内不得嵌套 <a>");

  const channelLinks = openingTags(feed, "Link").filter((tag) =>
    tag.includes("href={`/c/${p.channel_slug}`}")
  );
  assert.equal(channelLinks.length, 1, "Feed 应含频道 /c/{slug} 链接");
  assert.match(channelLinks[0], /className="source-name"/);
  const channelIdx = feed.indexOf(channelLinks[0]);
  assert.ok(channelIdx > mainEnd, "频道链接必须在主详情链接之外");
  assert.match(feed, /\{p\.channel_name\}/);
  // channel_slug 为空时回退为 span（非空 slug 的频道内链见下方断言）
  assert.match(feed, /<span\s+className="source-name"[\s\S]*?\{p\.channel_name\}/);
  assert.match(feed, /<div className="item-meta"[^>]*>/);

  // 保留标题、置顶标记、广告插位与零图单行
  assert.match(feed, /<span className="item-title">/);
  assert.match(feed, /<i className="pinned-flag">置顶<\/i>/);
  assert.match(feed, /ad && index === Math\.max\(0, ad\.position - 1\)/);
  assert.ok(!/<img\b[\s/>]/.test(feed), "列表需保持零图单行");
});

test("toFeedItems 透传 channel_slug，Feed 在非空 slug 时渲染 /c/{slug} 频道内链", () => {
  const post: FeedPost = {
    id: 1,
    channel_id: 1,
    title: "t1",
    content: "内容",
    image: "",
    source_name: "src",
    source_url: "https://example.com/item",
    author: "",
    platform: "",
    price: null,
    coupon: "",
    status: "published",
    is_pinned: 0,
    is_ad: 0,
    hot: 0,
    pv: 0,
    published_at: "2026-01-01 10:00:00",
    created_at: "2026-01-01 10:00:00",
    channel_name: "食品",
    channel_prefix: "食",
    channel_color: "#f00",
    channel_slug: "food",
    comment_count: 0,
    clicks: 0,
    monetizable: 0,
  };

  const [item] = toFeedItems([post]);
  assert.equal(item.channel_slug, "food", "toFeedItems 必须透传 channel_slug 供首屏 SSR 内链使用");
  assert.equal(item.channel_name, "食品");
  assert.equal(item.source_url, "", "其余不用字段仍补空值，避免 RSC flight 膨胀");
  assert.equal(item.created_at, "");
  assert.equal(toFeedItems([{ ...post, channel_slug: "" }])[0].channel_slug, "");

  const feed = readSrc(FEED);
  const channelLinks = openingTags(feed, "Link").filter((tag) =>
    tag.includes("href={`/c/${p.channel_slug}`}")
  );
  assert.equal(channelLinks.length, 1, "Feed 必须渲染频道 <Link href={`/c/${p.channel_slug}`}>");
  assert.match(channelLinks[0], /className="source-name"/);
  assert.match(
    feed,
    /p\.channel_slug\s*\?\s*\([\s\S]*?<Link[\s\S]*?href=\{`\/c\/\$\{p\.channel_slug\}`\}/
  );
});

test("/feedback?post= 链接（若存在）必须带 rel=nofollow", () => {
  const feedbackLinks = SOURCES.flatMap((rel) => {
    const src = readSrc(rel);
    return [...openingTags(src, "Link"), ...openingTags(src, "a")].filter((tag) =>
      tag.includes("/feedback?post=")
    );
  });
  if (feedbackLinks.length > 0) {
    for (const tag of feedbackLinks) {
      assert.match(tag, /rel="[^"]*\bnofollow\b[^"]*"/, `feedback 链接必须 nofollow：${tag}`);
    }
  } else {
    // 本批文件当前没有 feedback 链接，不强加；同时确认没有漏检的裸文本
    for (const rel of SOURCES) assert.ok(!readSrc(rel).includes("/feedback?post="));
  }
});
