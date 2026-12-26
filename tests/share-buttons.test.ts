/**
 * 分享按钮契约：纯函数 + 源码文本断言（零 DB / 零网络）。
 *
 * 本用例由 C1（share.ts / share-bar.tsx）落地；首页、详情页、footer 的接线断言
 * 由负责接线的并行 Coder 在其测试里覆盖，避免并行写入竞争。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { SHARE_PLATFORMS, buildShareActions, withShareUtm } from "../src/lib/share.ts";
import type { ShareAction, SharePlatform } from "../src/lib/share.ts";

const ROOT = resolve(import.meta.dirname, "..");
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

const PAGE_URL = "https://example.com/post/123?ref=home";
const TITLE = "线报测试标题 & 优惠";
const DESCRIPTION = "描述,含特殊字符 & 空格";
const EXPECTED_LABELS = ["微信", "微博", "QQ", "小红书", "抖音"];
const COPY_HINTS: Record<"wechat" | "xiaohongshu" | "douyin", string> = {
  wechat: "已复制，去微信粘贴分享",
  xiaohongshu: "已复制，去小红书粘贴分享",
  douyin: "已复制，去抖音粘贴分享",
};

function actionsFor(url = PAGE_URL, utmMedium?: string): ShareAction[] {
  return buildShareActions({ title: TITLE, url, description: DESCRIPTION, utmMedium });
}

function actionOf(actions: ShareAction[], platform: SharePlatform): ShareAction {
  const found = actions.find((item) => item.platform === platform);
  assert.ok(found, `缺少平台 ${platform}`);
  return found;
}

test("5 平台顺序与可见标签固定", () => {
  assert.deepEqual(SHARE_PLATFORMS, ["wechat", "weibo", "qq", "xiaohongshu", "douyin"]);
  const actions = actionsFor();
  assert.equal(actions.length, 5);
  assert.deepEqual(
    actions.map((item) => item.platform),
    [...SHARE_PLATFORMS]
  );
  assert.deepEqual(
    actions.map((item) => item.label),
    EXPECTED_LABELS
  );
  for (const item of actions) assert.ok(item.hint.length > 0, `${item.platform} 缺少 hint`);
});

test("withShareUtm 设置 UTM 三参数并保留原有查询参数", () => {
  const result = withShareUtm(PAGE_URL, "weibo", "social");
  const parsed = new URL(result);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.hostname, "example.com");
  assert.equal(parsed.pathname, "/post/123");
  assert.equal(parsed.searchParams.get("ref"), "home");
  assert.equal(parsed.searchParams.get("utm_source"), "weibo");
  assert.equal(parsed.searchParams.get("utm_medium"), "social");
  assert.equal(parsed.searchParams.get("utm_campaign"), "share");

  const overwritten = new URL(
    withShareUtm(
      "http://example.com/a?utm_source=old&utm_medium=old&utm_campaign=old&keep=1",
      "qq",
      "detail"
    )
  );
  assert.equal(overwritten.protocol, "http:");
  assert.equal(overwritten.searchParams.get("utm_source"), "qq");
  assert.equal(overwritten.searchParams.get("utm_medium"), "detail");
  assert.equal(overwritten.searchParams.get("utm_campaign"), "share");
  assert.equal(overwritten.searchParams.get("keep"), "1");
});

test("微博与 QQ 使用官方分享 URL 且参数经 encodeURIComponent 编码", () => {
  const actions = actionsFor();
  const weibo = actionOf(actions, "weibo");
  const qq = actionOf(actions, "qq");
  assert.equal(weibo.mode, "open");
  assert.equal(qq.mode, "open");

  const weiboUrl = withShareUtm(PAGE_URL, "weibo", "social");
  assert.ok(weibo.href?.startsWith("https://service.weibo.com/share/share.php?"));
  assert.ok(weibo.href?.includes(`url=${encodeURIComponent(weiboUrl)}`));
  assert.ok(weibo.href?.includes(`title=${encodeURIComponent(TITLE)}`));
  const weiboParsed = new URL(weibo.href ?? "");
  assert.equal(weiboParsed.searchParams.get("url"), weiboUrl);
  assert.equal(weiboParsed.searchParams.get("title"), TITLE);

  const qqUrl = withShareUtm(PAGE_URL, "qq", "social");
  assert.ok(qq.href?.startsWith("https://connect.qq.com/widget/shareqq/index.html?"));
  assert.ok(qq.href?.includes(`url=${encodeURIComponent(qqUrl)}`));
  assert.ok(qq.href?.includes(`title=${encodeURIComponent(TITLE)}`));
  assert.ok(qq.href?.includes(`desc=${encodeURIComponent(DESCRIPTION)}`));
  const qqParsed = new URL(qq.href ?? "");
  assert.equal(qqParsed.searchParams.get("url"), qqUrl);
  assert.equal(qqParsed.searchParams.get("title"), TITLE);
  assert.equal(qqParsed.searchParams.get("desc"), DESCRIPTION);
});

test("utmMedium 默认 social，可由调用方覆盖", () => {
  const defaultUrl = new URL(
    actionOf(actionsFor(), "wechat").copyText?.slice(TITLE.length + 1) ?? ""
  );
  assert.equal(defaultUrl.searchParams.get("utm_medium"), "social");
  const customUrl = new URL(
    actionOf(actionsFor(PAGE_URL, "detail"), "wechat").copyText?.slice(TITLE.length + 1) ?? ""
  );
  assert.equal(customUrl.searchParams.get("utm_medium"), "detail");
  assert.equal(customUrl.searchParams.get("utm_source"), "wechat");
});

test("微信/小红书/抖音为 copy 模式，copyText 与 hint 符合契约", () => {
  const actions = actionsFor();
  for (const platform of ["wechat", "xiaohongshu", "douyin"] as const) {
    const action = actionOf(actions, platform);
    assert.equal(action.mode, "copy");
    assert.equal(action.href, undefined);
    assert.equal(action.hint, COPY_HINTS[platform]);
    const expectedUrl = withShareUtm(PAGE_URL, platform, "social");
    assert.equal(action.copyText, `${TITLE} ${expectedUrl}`);
    assert.equal(new URL(expectedUrl).searchParams.get("utm_source"), platform);
    assert.equal(new URL(expectedUrl).searchParams.get("utm_campaign"), "share");
  }
});

test("javascript: 与非法 URL 一律拒绝，所有动作不产生危险链接", () => {
  const invalid = [
    "",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "/relative/path",
    "not-a-url",
  ];
  for (const url of invalid) {
    assert.equal(withShareUtm(url, "wechat", "social"), "", `应拒绝 ${url}`);
    const actions = actionsFor(url);
    assert.equal(actions.length, 5);
    for (const action of actions) {
      if (action.mode === "open") assert.equal(action.href, "", `open 动作应禁用：${url}`);
      else assert.equal(action.copyText, "", `copy 动作应禁用：${url}`);
    }
    assert.ok(!JSON.stringify(actions).includes("javascript:"), `不得透传危险链接：${url}`);
  }
});

test("ShareBar 源码契约：data-share / noopener / 复制反馈与 CSP 安全", () => {
  const bar = readSrc("src/components/share-bar.tsx");
  const lib = readSrc("src/lib/share.ts");

  assert.ok(bar.startsWith('"use client";'));
  assert.match(bar, /data-share=\{action\.platform\}/);
  assert.match(bar, /aria-label=\{`分享到\$\{action\.label\}`\}/);
  assert.ok(bar.includes('className="btn btn-ghost"'));
  assert.ok(bar.includes('target="_blank"'));
  assert.ok(bar.includes('rel="nofollow noopener noreferrer"'));
  assert.ok(bar.includes('className = "share-bar"'));
  assert.ok(bar.includes("navigator.clipboard.writeText"));
  assert.ok(bar.includes('execCommand("copy")'));
  assert.ok(bar.includes("window.location.href"));
  assert.ok(bar.includes("useEffect"));
  assert.ok(bar.includes("clearTimeout"));
  assert.ok(bar.includes("1600"));
  assert.ok(bar.includes("已复制"));
  assert.ok(!/<script[\s>]/i.test(bar), "不得含内联 script");
  assert.ok(!/<img[\s>]/i.test(bar), "不得含外链图片");
  assert.ok(!/style=\{\{|\.style\./.test(bar), "不得含内联 style");
  assert.ok(!/https?:\/\//.test(bar), "组件自身不得硬编码外链");

  assert.ok(lib.includes("https://service.weibo.com/share/share.php?url="));
  assert.ok(lib.includes("https://connect.qq.com/widget/shareqq/index.html?url="));
  assert.ok(lib.includes("encodeURIComponent"));
  assert.ok(lib.includes('parsed.protocol !== "http:" && parsed.protocol !== "https:"'));
  assert.ok(lib.includes('utm_campaign", "share"'));
});

test("首页右栏源码顺序：Ranking → rank-more → 分享面板（含 SiteQrCard）→ GroupQrCard", () => {
  const page = readSrc("src/app/(site)/page.tsx");
  const idxRanking = page.indexOf("<Ranking");
  const idxRankMore = page.indexOf('className="rank-more"');
  const idxShare = page.indexOf('aria-label="分享本站"');
  const idxSiteQr = page.indexOf("<SiteQrCard />");
  const idxGroup = page.indexOf("<GroupQrCard />");

  assert.ok(idxRanking >= 0, "首页缺少 <Ranking");
  assert.ok(idxRankMore > idxRanking, "rank-more 必须位于 Ranking 之后");
  assert.ok(idxShare > idxRanking, "分享面板必须位于 Ranking 之后");
  assert.match(
    page,
    /<Ranking\b[^>]*\/>\s*<Link\b[^>]*className="rank-more"/,
    "rank-more 应紧跟 Ranking"
  );
  assert.ok(idxSiteQr > idxShare, "分享面板内必须含 <SiteQrCard />");
  const panelEnd = page.indexOf("</section>", idxShare);
  assert.ok(panelEnd > idxShare && idxSiteQr < panelEnd, "SiteQrCard 应位于分享面板 section 内");
  assert.ok(idxGroup > idxShare, "GroupQrCard 必须位于分享面板之后");
});

test("SiteQrCard 源码契约：站点二维码直出且无群二维码文案与危险写法", () => {
  const card = readSrc("src/components/site-qr-card.tsx");

  assert.ok(card.includes("siteQrDataUrl()"), "必须调用 siteQrDataUrl()");
  assert.ok(card.includes('alt="扫码打开线报局首页"'), "alt 必须固定为扫码打开线报局首页");
  assert.ok(card.includes("SITE_QR_URL"), "必须使用 SITE_QR_URL");
  assert.ok(!card.includes(".panel-title"), "不得使用 .panel-title");
  assert.ok(!card.includes("线报局 QQ 群加群二维码"), "不得混入群二维码 alt 文案");
  assert.ok(!/<script[\s>]/i.test(card), "不得含 <script>");
  assert.ok(!/style=\{\{|\.style\.|\sstyle="/.test(card), "不得含内联 style");
});
