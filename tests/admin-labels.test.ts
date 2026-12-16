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

test("后台 TYPE_LABEL 改为自有键判断，原型链键回退原值不炸渲染", () => {
  const sourcesPage = read("src/app/admin/(protected)/sources/page.tsx");
  const pushPage = read("src/app/admin/(protected)/push/page.tsx");

  // 旧的 `TYPE_LABEL[x] ?? x` 会对 constructor/toString 取到继承函数导致渲染异常
  assert.doesNotMatch(sourcesPage, /TYPE_LABEL\[[^\]]+\]\s*\?\?/);
  assert.doesNotMatch(pushPage, /TYPE_LABEL\[[^\]]+\]\s*\?\?/);
  assert.match(
    sourcesPage,
    /Object\.hasOwn\(TYPE_LABEL, s\.type\) \? TYPE_LABEL\[s\.type\] : s\.type/
  );
  assert.match(
    pushPage,
    /Object\.hasOwn\(TYPE_LABEL, c\.type\) \? TYPE_LABEL\[c\.type\] : c\.type/
  );
  assert.match(
    pushPage,
    /Object\.hasOwn\(TYPE_LABEL, l\.type\) \? TYPE_LABEL\[l\.type\] : l\.type/
  );

  for (const name of ["constructor", "toString", "valueOf", "__proto__"]) {
    const label = Object.hasOwn({ bark: "Bark" }, name) ? "Bark" : name;
    assert.equal(label, name, `非自有键必须回退原值：${name}`);
  }
});

test("后台写入白名单：采集源/推送类型与页面选项一致，非法值不落库", () => {
  const adminActions = read("src/app/admin/actions.ts");
  const sourcesPage = read("src/app/admin/(protected)/sources/page.tsx");
  const pushPage = read("src/app/admin/(protected)/push/page.tsx");

  const extractSet = (name: string): string[] => {
    const m = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(adminActions);
    assert.ok(m, `actions.ts 缺少 ${name}`);
    return (m[1].match(/"([^"]+)"/g) ?? []).map((s) => s.slice(1, -1)).sort();
  };

  // sources 页面下拉选项即可用 source type 全集
  const sourceOptions = [...sourcesPage.matchAll(/<option value="([^"]+)">/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(extractSet("ALLOWED_SOURCE_TYPES"), sourceOptions);
  assert.ok(sourceOptions.includes("html") && sourceOptions.includes("rss"));
  assert.ok(sourceOptions.includes("json") && sourceOptions.includes("weibo"));
  assert.ok(sourceOptions.includes("demo"));

  // push 页面 TYPE_LABEL 键与 push.ts 分发类型一致
  const pushBlock =
    /const TYPE_LABEL: Record<string, string> = \{([\s\S]*?)\};/.exec(pushPage)?.[1] ?? "";
  const pushTypes = [...pushBlock.matchAll(/^\s*([a-z]+):/gm)].map((m) => m[1]).sort();
  assert.deepEqual(extractSet("ALLOWED_PUSH_TYPES"), pushTypes);
  assert.ok(pushTypes.includes("bark") && pushTypes.includes("webpush"));

  const bodyOf = (fn: string): string => {
    const start = adminActions.indexOf(`export async function ${fn}`);
    assert.ok(start >= 0, `actions.ts 缺少 ${fn}`);
    const end = adminActions.indexOf("export async function ", start + 1);
    return adminActions.slice(start, end < 0 ? undefined : end);
  };

  const addSource = bodyOf("addSourceAction");
  assert.match(
    addSource,
    /if \(!ALLOWED_SOURCE_TYPES\.has\(type\)\) redirect\("\/admin\/sources\?error=invalid"\);/
  );
  assert.ok(
    addSource.indexOf("ALLOWED_SOURCE_TYPES.has(type)") < addSource.indexOf("createSource(")
  );
  assert.ok(
    addSource.indexOf("ALLOWED_SOURCE_TYPES.has(type)") <
      addSource.indexOf('redirect("/admin/sources?error=invalid")')
  );

  const addPush = bodyOf("addPushChannelAction");
  assert.match(addPush, /if \(!ALLOWED_PUSH_TYPES\.has\(type\)\) return;/);
  assert.ok(
    addPush.indexOf("ALLOWED_PUSH_TYPES.has(type)") < addPush.indexOf("createPushChannel(")
  );
});

test("runAutoReviewAction 除 revalidatePath 外同时 refreshAll 失效缓存", () => {
  const adminActions = read("src/app/admin/actions.ts");
  const start = adminActions.indexOf("export async function runAutoReviewAction");
  assert.ok(start >= 0);
  const end = adminActions.indexOf("export async function ", start + 1);
  const body = adminActions.slice(start, end < 0 ? undefined : end);
  assert.match(body, /await runAutoReviewOnce\(true\);/);
  assert.match(body, /refreshAll\(\);/);
  assert.match(body, /revalidatePath\("\/admin"\);/);
  assert.match(body, /revalidatePath\("\/admin\/auto-review"\);/);
  assert.ok(body.indexOf("refreshAll();") > body.indexOf("runAutoReviewOnce(true)"));
});
