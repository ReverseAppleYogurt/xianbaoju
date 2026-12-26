/**
 * 便捷分享 / 自动识别失效 / 展示层重复识别 / 列表筛选的纯函数与源码契约（零 DB / 零网络）。
 *
 * 本文件未列入 package.json scripts.test（信任根不可改），通过
 * tests/migrations-expiry.test.ts 顶部 side-effect import 纳入 npm test。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildSystemShareText, postQrDataUrl, postShareUrl } from "../src/lib/post-share.ts";
import { describeInvalidReason, isPostInvalid } from "../src/lib/post-validity-display.ts";
import { detectDisplayDuplicates } from "../src/lib/dedupe-display.ts";
import {
  EMPTY_FILTERS,
  hasPostFilters,
  parsePostFilters,
  postFilterCacheKey,
  postFilterQuery,
} from "../src/lib/post-filters.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

const NOW = "2026-12-26 12:00";

test("postShareUrl：正整数映射到本站详情页，非法 id 返回空串", () => {
  assert.equal(postShareUrl(1), "https://xianbaoju.com/p/1");
  assert.equal(postShareUrl(123456), "https://xianbaoju.com/p/123456");
  for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(postShareUrl(bad), "", `非法 id ${String(bad)} 必须返回空串`);
  }
  assert.equal(postShareUrl("1" as unknown as number), "");
});

test("buildSystemShareText：仅放行 http/https，非法协议清空 url/text 但保留安全标题", () => {
  assert.deepEqual(buildSystemShareText(" 京东纸巾特价 ", "https://xianbaoju.com/p/1"), {
    title: "京东纸巾特价",
    text: "京东纸巾特价",
    url: "https://xianbaoju.com/p/1",
  });
  assert.deepEqual(buildSystemShareText("活动", "http://example.com/a?b=1"), {
    title: "活动",
    text: "活动",
    url: "http://example.com/a?b=1",
  });
  assert.deepEqual(buildSystemShareText(" 标题\u0007\n ", "https://xianbaoju.com/p/2"), {
    title: "标题",
    text: "标题",
    url: "https://xianbaoju.com/p/2",
  });
  for (const bad of [
    "",
    "not-a-url",
    "javascript:alert(1)",
    "data:text/html,<script>",
    "ftp://example.com/a",
    "file:///etc/passwd",
  ]) {
    assert.deepEqual(
      buildSystemShareText("标题", bad),
      { title: "标题", text: "", url: "" },
      `非法 URL ${bad} 必须清空 text/url`
    );
  }
});

test("postQrDataUrl：本条线报生成安全 SVG data URL，非法 id 返回空串", () => {
  const dataUrl = postQrDataUrl(42);
  const prefix = "data:image/svg+xml,";
  assert.ok(dataUrl.startsWith(prefix), "必须以 data:image/svg+xml, 开头");
  const svg = decodeURIComponent(dataUrl.slice(prefix.length));
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"), "解码后必须是完整 SVG");
  assert.ok(svg.includes("<path "), "SVG 必须包含 QR 模块 path");
  assert.ok(svg.includes('aria-label="扫码打开线报局首页"'));
  assert.ok(!/<script[\s>]/i.test(svg), "SVG 不得含 <script>");
  assert.equal(postQrDataUrl(0), "");
  assert.equal(postQrDataUrl(-3), "");
  assert.notEqual(postQrDataUrl(42), postQrDataUrl(43), "不同帖子应生成不同二维码");
});

test("isPostInvalid / describeInvalidReason：invalid_score>=50 与高置信过期", () => {
  assert.equal(isPostInvalid({ invalid_score: 50 }, NOW), true);
  assert.equal(isPostInvalid({ invalid_score: 60 }, NOW), true);
  assert.equal(isPostInvalid({ invalid_score: 49 }, NOW), false);
  assert.equal(isPostInvalid({}, NOW), false);

  assert.equal(isPostInvalid({ expires_at: "2026-12-26 11:59", expiry_confidence: 2 }, NOW), true);
  assert.equal(isPostInvalid({ expires_at: "2026-12-26 12:00", expiry_confidence: 2 }, NOW), true);
  assert.equal(isPostInvalid({ expires_at: "2026-12-26 12:01", expiry_confidence: 2 }, NOW), false);
  assert.equal(isPostInvalid({ expires_at: "2026-12-26 11:59", expiry_confidence: 1 }, NOW), false);
  assert.equal(isPostInvalid({ expires_at: "", expiry_confidence: 2 }, NOW), false);
});

test("describeInvalidReason：reason 码映射、带计数写法、顺序取首个已知码", () => {
  const cases: Array<[string, string]> = [
    ["source_dead", "源站失效"],
    ["expired", "已过活动期"],
    ["comment_dead", "评论反馈已失效"],
    ["comment_dead:3", "评论反馈已失效"],
    ["stale", "长期未更新"],
    ["no_image", "缺少图片"],
    ["unknown,source_dead,no_image", "源站失效"],
  ];
  for (const [reason, expected] of cases) {
    assert.equal(
      describeInvalidReason({ invalid_score: 50, invalid_reason: reason }, NOW),
      expected,
      `reason=${reason}`
    );
  }
  assert.equal(
    describeInvalidReason(
      { expires_at: "2026-12-20 00:00", expiry_confidence: 2, invalid_reason: "" },
      NOW
    ),
    "已过活动期"
  );
  assert.equal(
    describeInvalidReason({ invalid_score: 50, invalid_reason: "unknown_code" }, NOW),
    "已失效"
  );
  // 非失效一律返回 ""，即使带着 reason 码也不能误报
  assert.equal(describeInvalidReason({}, NOW), "");
  assert.equal(
    describeInvalidReason({ invalid_score: 10, invalid_reason: "source_dead" }, NOW),
    ""
  );
  assert.equal(
    describeInvalidReason(
      { expires_at: "2026-12-20 00:00", expiry_confidence: 1, invalid_reason: "expired" },
      NOW
    ),
    ""
  );
});

test("detectDisplayDuplicates：相同标题高相似命中，价格差>15% 不命中，peers 不含自身", () => {
  const title = "京东自营 纸巾 24包 特价";
  const items = [
    { id: 1, title, price: 100 },
    { id: 2, title, price: 110 }, // 相对差 10/110 ≈ 9.1% ≤ 15%
    { id: 3, title, price: 130 }, // 与 1/2 相对差 30/130、20/130 ≈ 15.4% 均 > 15%
  ];
  const hits = detectDisplayDuplicates(items);
  assert.deepEqual(
    [...hits.keys()].sort((a, b) => a - b),
    [1, 2]
  );
  assert.equal(hits.get(1)?.score, 1);
  assert.equal(hits.get(3), undefined, "价格差超过 15% 的同标题不判重");

  for (const [id, { peers }] of hits) {
    assert.ok(peers.length > 0);
    assert.ok(
      peers.every((p) => p.id !== id),
      `id=${id} 的 peers 不得包含自身`
    );
  }
  assert.deepEqual(
    hits.get(1)?.peers.map((p) => p.id),
    [2]
  );
  assert.deepEqual(
    hits.get(2)?.peers.map((p) => p.id),
    [1]
  );
  assert.equal(detectDisplayDuplicates([]).size, 0);
  assert.equal(detectDisplayDuplicates([items[0]]).size, 0);
});

test("detectDisplayDuplicates：默认阈值 0.90 边界（0.90 命中、0.875 与 0.82 不命中）", () => {
  // 两组标题的 similarity 已由 dedupe.ts 三元组 Jaccard 锁定：0.90 与 0.875
  const exact90 = [
    { id: 10, title: "京东自营好价纸巾24包限" },
    { id: 11, title: "京东自营好价纸巾24包" },
  ];
  const below90 = [
    { id: 20, title: "限时好价 小米充电宝 10000mAh" },
    { id: 21, title: "限时好价 小米充电宝 10000mAh 券后" },
  ];
  const defaultHits = detectDisplayDuplicates([...exact90, ...below90]);
  assert.equal(defaultHits.get(10)?.score, 0.9);
  assert.equal(defaultHits.get(11)?.score, 0.9);
  assert.equal(defaultHits.get(20), undefined, "默认 0.90 下 similarity=0.875 不命中");
  assert.equal(defaultHits.get(21), undefined);

  const ingestHits = detectDisplayDuplicates([...exact90, ...below90], 0.82);
  assert.equal(ingestHits.get(20)?.score, 0.875, "显式 0.82 阈值下 0.875 命中");

  assert.equal(detectDisplayDuplicates(exact90, 0.91).size, 0, "高于 0.90 时 0.90 不命中");
  assert.equal(detectDisplayDuplicates(exact90, 0.9).size, 2, "阈值边界为闭区间 >= threshold");
});

test("parsePostFilters / postFilterQuery / postFilterCacheKey 包含 showExpired 与 hideDuplicates", () => {
  assert.equal(EMPTY_FILTERS.showExpired, false);
  assert.equal(EMPTY_FILTERS.hideDuplicates, false);

  const filters = parsePostFilters({ showExpired: "1", hideDuplicates: "1" });
  assert.equal(filters.showExpired, true);
  assert.equal(filters.hideDuplicates, true);
  assert.equal(hasPostFilters(filters), true);
  assert.equal(parsePostFilters({ showExpired: "0", hideDuplicates: "true" }).showExpired, false);
  assert.equal(
    parsePostFilters({ showExpired: "0", hideDuplicates: "true" }).hideDuplicates,
    false
  );
  assert.equal(hasPostFilters(parsePostFilters({ showExpired: "1" })), true);
  assert.equal(hasPostFilters(parsePostFilters({ hideDuplicates: "1" })), true);

  const query = postFilterQuery(filters);
  assert.equal(query, "?showExpired=1&hideDuplicates=1");
  assert.deepEqual(
    parsePostFilters(Object.fromEntries(new URLSearchParams(query.slice(1)))),
    filters
  );

  const keys = new Set<string>();
  for (const showExpired of [false, true]) {
    for (const hideDuplicates of [false, true]) {
      keys.add(postFilterCacheKey({ ...EMPTY_FILTERS, showExpired, hideDuplicates }));
    }
  }
  assert.equal(keys.size, 4, "两个布尔维度的四种组合必须产生四个不同缓存键");
  assert.notEqual(
    postFilterCacheKey({ ...EMPTY_FILTERS, showExpired: true }),
    postFilterCacheKey(EMPTY_FILTERS)
  );
  assert.notEqual(
    postFilterCacheKey({ ...EMPTY_FILTERS, hideDuplicates: true }),
    postFilterCacheKey(EMPTY_FILTERS)
  );
});

test("源码契约：列表菜单分享角标、筛选条、详情页便捷分享与安全边界", () => {
  const feed = readSrc("src/components/feed.tsx");
  for (const token of ["分享这条", "已失效", "疑似重复"]) {
    assert.ok(feed.includes(token), `feed.tsx 必须包含「${token}」`);
  }
  assert.ok(!feed.includes("data-share"), "feed.tsx 不得再挂旧 data-share 属性");

  const filterBar = readSrc("src/components/filter-bar.tsx");
  assert.match(filterBar, /type="checkbox"[^>]*name="showExpired"/s);
  assert.match(filterBar, /type="checkbox"[^>]*name="hideDuplicates"/s);

  const detailPage = readSrc("src/app/(site)/p/[id]/page.tsx");
  assert.ok(detailPage.includes("PostShareExtras"), "详情页必须挂载 PostShareExtras");
  assert.ok(detailPage.includes("相似线报"), "详情页必须渲染「相似线报」");

  const extras = readSrc("src/components/post-share-extras.tsx");
  assert.ok(extras.includes('data-post-share="system"'));
  assert.ok(extras.includes('data-post-share="qr-toggle"'));
  assert.ok(extras.includes('alt="扫码打开本条线报"'));
  assert.ok(!extras.includes("data-share"), "post-share-extras.tsx 不得挂 data-share");
  assert.ok(!/<script[\s>]/i.test(extras), "post-share-extras.tsx 不得含 <script>");
  assert.ok(!/\bstyle\s*=/.test(extras), "post-share-extras.tsx 不得含内联 style");
});
