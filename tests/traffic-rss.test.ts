import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Module from "node:module";

import { normalizeSite } from "../src/lib/seo-geo.ts";
import { parseStamp } from "../src/lib/format.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const source = (rel: string) => readFileSync(path.resolve(ROOT, "tests", rel), "utf8");

const RSS_ROUTE = "../src/app/rss.xml/route.ts";
const CHANNEL_RSS_ROUTE = "../src/app/(site)/c/[slug]/rss.xml/route.ts";
const SITEMAP_INDEX_ROUTE = "../src/app/sitemap-index.xml/route.ts";
const SITEMAP_POSTS_ROUTE = "../src/app/sitemap/posts/[page]/route.ts";
const LLMS_ROUTE = "../src/app/llms.txt/route.ts";
const LLMS_FULL_ROUTE = "../src/app/llms-full.txt/route.ts";

/**
 * 路由文件使用 `@/` tsconfig 别名与大量无扩展名相对导入；给 node --experimental-strip-types
 * 注册最小 resolve 钩子，让测试能直接 import 路由导出的纯 helper，无需改工程配置。
 */
type ResolveContext = { parentURL?: string };
type NextResolve = (specifier: string, context: ResolveContext) => unknown;
type ResolveHook = (
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve
) => unknown;

// @types/node 22.10 尚未声明 registerHooks（Node 22.23 运行时已提供）
const registerHooks = (
  Module as unknown as { registerHooks: (hooks: { resolve: ResolveHook }) => void }
).registerHooks;

registerHooks({
  resolve(specifier: string, context: ResolveContext, nextResolve: NextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.join(ROOT, "src", `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(target).href, context);
    }
    if (
      specifier.startsWith(".") &&
      !/\.(?:ts|tsx|js|mjs|cjs|json|node)$/.test(specifier) &&
      context.parentURL?.startsWith("file://")
    ) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      if (existsSync(`${candidate}.ts`)) {
        return nextResolve(pathToFileURL(`${candidate}.ts`).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

test("normalizeSite 去掉尾斜杠后不再产生 //p/ 或 //jump", async () => {
  const root = normalizeSite("https://xianbaoju.com/");
  assert.equal(root, "https://xianbaoju.com");
  assert.equal(normalizeSite("https://xianbaoju.com///"), "https://xianbaoju.com");
  assert.equal(normalizeSite("https://xianbaoju.com"), "https://xianbaoju.com");
  assert.ok(!`${root}/p/1`.includes("//p/"), "帖子链接不得含 //p/");
  assert.ok(!`${root}/jump?u=x&p=1`.includes("//jump"), "跳转链接不得含 //jump");

  for (const rel of [RSS_ROUTE, CHANNEL_RSS_ROUTE]) {
    const src = source(rel);
    assert.match(src, /const SITE = normalizeSite\(/, `${rel} 必须用 normalizeSite 规范化 SITE`);
    assert.doesNotMatch(src, /const SITE = process\.env/, `${rel} 不得再裸用带尾斜杠的 SITE`);
  }
});

test("enclosureMimeType 按扩展名推断图片 MIME，未知回落 image/jpeg", async () => {
  const { enclosureMimeType } = await import(RSS_ROUTE);
  assert.equal(enclosureMimeType("https://img.example.com/a.png"), "image/png");
  assert.equal(enclosureMimeType("https://img.example.com/a.webp"), "image/webp");
  assert.equal(enclosureMimeType("https://img.example.com/a.gif"), "image/gif");
  assert.equal(enclosureMimeType("https://img.example.com/a.jpg"), "image/jpeg");
  assert.equal(enclosureMimeType("https://img.example.com/a.jpeg"), "image/jpeg");
  assert.equal(enclosureMimeType("/img/A.PNG?w=640&q=80"), "image/png");
  assert.equal(enclosureMimeType("/img/a.webp#fragment"), "image/webp");
  assert.equal(enclosureMimeType("/img/no-ext"), "image/jpeg");
  assert.equal(enclosureMimeType("/img/a.svg"), "image/jpeg");
  assert.equal(enclosureMimeType("/img/a.constructor"), "image/jpeg");
  assert.match(
    source(RSS_ROUTE),
    /<enclosure url="\$\{escapeXml\(image\)\}" type="\$\{enclosureMimeType\(image\)\}" \/>/,
    "enclosure type 必须由 enclosureMimeType 推断"
  );
});

test("RSS pubDate 显式带时区（GMT），且与 published_at 表示同一时刻", async () => {
  const { rssPubDate } = await import(RSS_ROUTE);
  const { channelRssPubDate } = await import(CHANNEL_RSS_ROUTE);
  const stamp = "2026-12-27 10:20:30";
  const expected = parseStamp(stamp).toUTCString();

  assert.match(rssPubDate(stamp), /GMT$/, "全站 RSS pubDate 必须显式带时区");
  assert.match(channelRssPubDate(stamp), /GMT$/, "频道 RSS pubDate 必须显式带时区");
  assert.equal(rssPubDate(stamp), expected);
  assert.equal(channelRssPubDate(stamp), expected);
  assert.equal(rssPubDate("2026-12-27T10:20:30+08:00"), expected);
  assert.equal(rssPubDate("", new Date(0)), new Date(0).toUTCString(), "非法时间戳走传入回落");
  assert.match(
    source(RSS_ROUTE),
    /<pubDate>\$\{escapeXml\(rssPubDate\(p\.published_at\)\)\}<\/pubDate>/
  );
  assert.match(
    source(CHANNEL_RSS_ROUTE),
    /<pubDate>\$\{escapeXml\(channelRssPubDate\(p\.published_at\)\)\}<\/pubDate>/
  );
});

test("RSS guid 为永久链接，既有 description / content:encoded / 响应头语义不回退", async () => {
  const rss = source(RSS_ROUTE);
  assert.match(rss, /<guid isPermaLink="true">\$\{escapeXml\(url\)\}<\/guid>/);
  assert.doesNotMatch(rss, /isPermaLink="false"/);
  assert.match(
    rss,
    /<description>\$\{escapeXml\(plainSummary\(p\.content, 200\)\)\}<\/description>/
  );
  assert.match(rss, /absoluteJumpLinks\(renderContent\(p\.content, p\.id\), SITE\)/);
  assert.match(rss, /"Cache-Control": "public, max-age=300"/, "/rss.xml 精确缓存头须保持不变");
  assert.match(rss, /"Content-Type": "application\/rss\+xml; charset=utf-8"/);
  const channel = source(CHANNEL_RSS_ROUTE);
  assert.match(
    channel,
    /<description>\$\{escapeXml\(plainSummary\(p\.content, 200\)\)\}<\/description>/,
    "频道 RSS description 无裸 URL 口径不变"
  );
});

test("机器可读端点追加 stale-while-revalidate=600（保留既有 max-age）", () => {
  const routes = [
    [CHANNEL_RSS_ROUTE, "public, max-age=300, stale-while-revalidate=600"],
    [SITEMAP_INDEX_ROUTE, "public, max-age=300, stale-while-revalidate=600"],
    [SITEMAP_POSTS_ROUTE, "public, max-age=600, stale-while-revalidate=600"],
    [LLMS_ROUTE, "public, max-age=600, stale-while-revalidate=600"],
    [LLMS_FULL_ROUTE, "public, max-age=600, stale-while-revalidate=600"],
  ] as const;
  for (const [rel, expected] of routes) {
    assert.ok(
      source(rel).includes(`"Cache-Control": "${expected}"`),
      `${rel} 应保留原 max-age 并追加 stale-while-revalidate=600`
    );
  }
  // /rss.xml 的精确断言由 tests/api-contract.test.ts:593 锁定，不加后缀以免破坏既有契约。
  assert.ok(
    source(RSS_ROUTE).includes('"Cache-Control": "public, max-age=300"'),
    "/rss.xml 缓存头须与既有契约完全一致"
  );
  assert.equal(
    source(SITEMAP_INDEX_ROUTE).match(/<lastmod>/g)?.length ?? 0,
    0,
    "不得新增 sitemap lastmod"
  );
});
