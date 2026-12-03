import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const analytics = read("src/app/admin/(protected)/analytics/page.tsx");
const admin = read("src/app/admin/(protected)/page.tsx");
const charts = read("src/components/admin-charts.tsx");
const regionMap = read("src/components/admin-region-map.tsx");

test("三个 IP 面板标题与 valueLabel 使用完整来源 IP 口径", () => {
  // 在线来源 IP：标题去掉「段」，口径标注完整 IP
  assert.match(analytics, /在线来源 IP TOP10（近 5 分钟）/);
  assert.match(analytics, /valueLabel="请求次数（按来源 IP）"/);
  // 安全预警：来源 IP TOP10 + 事件次数按来源 IP
  assert.match(analytics, /来源 IP TOP10/);
  assert.match(analytics, /valueLabel="事件次数（按来源 IP）"/);
  // 转链点击来源 IP TOP10（今日）
  assert.match(analytics, /转链点击来源 IP TOP10（今日）/);
  assert.match(analytics, /valueLabel="点击次数（按来源 IP）"/);

  // 旧的脱敏说法已移除，避免说明与展示口径打架
  assert.doesNotMatch(analytics, /在线来源 IP 段 TOP10/);
  assert.doesNotMatch(analytics, /事件次数（按脱敏 IP 段）/);
  assert.doesNotMatch(analytics, /持续走高的 IP 段/);
  assert.doesNotMatch(analytics, /IPv4 只保留前三段/);
});

test("statClickIps 被 import 并在 Promise.all 中调用", () => {
  assert.match(analytics, /statClickIps,/);
  assert.match(analytics, /statClickIps\(\),/);
  assert.match(analytics, /clickIpRows = clickIps\.map\(/);
});

test("三个 IP 面板把 region 原文转成人读地址（现有 GeoIP 口径）", () => {
  assert.match(analytics, /function formatIpAddress\(address: string\): string/);
  assert.match(analytics, /if \(!address\) return "地址未知"/);
  assert.match(
    analytics,
    /if \(address in REGION_LABELS\) return REGION_LABELS\[address as RegionClass\]/
  );
  assert.match(analytics, /if \(!address\.includes\("\|"\)\) return address/);
  assert.match(analytics, /\.join\("·"\)/);
  // 三个面板都把 address 作为第二显示（hint），不在 UI 侧重算 IP
  assert.equal((analytics.match(/hint: formatIpAddress\(/g) ?? []).length, 2);
  assert.match(analytics, /\$\{formatIpAddress\(row\.address\)\} · 访客 \$\{row\.visitors\}/);
  assert.match(analytics, /访客 \$\{row\.visitors\}/);
});

test("BarChart 可选列宽 + IP 面板传宽，完整 IP/地址在 DOM 文本中可读", () => {
  assert.match(charts, /labelWidth = 92/);
  assert.match(charts, /hintWidth = 46/);
  assert.match(charts, /width: labelWidth/);
  assert.match(charts, /width: hintWidth/);
  // 三个 IP 面板都传足够宽度（IPv6 最长 39 字符 / 地址列省·市或国家名）
  assert.equal((analytics.match(/labelWidth=\{480\}/g) ?? []).length, 3);
  assert.equal((analytics.match(/hintWidth=\{200\}/g) ?? []).length, 3);
});

test("PV/UV 中文后缀在三处 UI、口径说明与读屏一致", () => {
  assert.match(analytics, /今日 PV（页面浏览量）/);
  assert.match(analytics, /今日 UV（独立访客数）/);
  assert.match(admin, /今日 PV（页面浏览量）/);
  assert.match(admin, /今日 UV（独立访客数）/);
  assert.match(charts, /label: "PV 页面浏览量"/);
  assert.match(charts, /label: "UV 独立访客数"/);
  assert.match(charts, /趋势折线图（PV 页面浏览量 \/ UV 独立访客数 \/ 点击）/);
  assert.match(analytics, /UV（独立访客数）按自然日去重/);
  assert.match(regionMap, /浏览量 PV（页面浏览量）/);
});

test("SECURITY_LABELS 文案保持原样（captcha-hardening.test.ts 直接读源码）", () => {
  assert.match(analytics, /captcha_fail: "验证码失败"/);
  assert.match(analytics, /captcha_block: "验证码冷却拦截"/);
});
