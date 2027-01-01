/**
 * 统计分析页排版与时段面板契约（2027-01-01）：
 * 1. 登录时段分布面板搬到页面最底（趋势之后）；
 * 2. 新增「非用户登录时段点击统计」面板（点击逐小时 + 无登录标注）；
 * 3. 全部统计面板平铺（analytics-grid 两列网格，整行面板 analytics-span-2）。
 * 纯源码契约测试，零 DB 依赖；防止后续改动悄悄把面板搬回去或删掉对照口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const read = (p: string): string =>
  fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

test("登录时段面板搬到页面最底（趋势之后），非用户登录时段点击统计紧随其旁", () => {
  const page = read("../src/app/admin/(protected)/analytics/page.tsx");
  const trendIdx = page.indexOf('<div className="section-title">趋势</div>');
  const loginPanelIdx = page.indexOf("登录时段分布（近 7 天）");
  const clickPanelIdx = page.indexOf("非用户登录时段点击统计（近 7 天）");
  assert.ok(trendIdx > 0, "趋势区块存在");
  assert.ok(loginPanelIdx > trendIdx, "登录时段分布必须位于趋势区块之后（页面最底）");
  assert.ok(clickPanelIdx > trendIdx, "非用户登录时段点击统计也位于页面最底");
  assert.ok(clickPanelIdx > 0);

  // 新面板数据链：statClickHours 导入 + 调用 + 「0 次登录的小时标注无登录」判定逻辑本体。
  // 不用宽松的 /无登录/（会被面板说明文案命中），锚定实现代码防止描述在逻辑被删后仍绿。
  assert.match(page, /statClickHours,/);
  assert.match(page, /statClickHours\(7\),/);
  assert.match(
    page,
    /const loginCountByHour = new Map\(loginHours\.map\(\(h\) => \[h\.hour, h\.count\]\)\)/
  );
  assert.match(
    page,
    /hint: \(loginCountByHour\.get\(h\.hour\) \?\? 0\) === 0 \? "无登录" : ""/,
    "0 次登录的小时必须标注无登录（非用户登录时段）"
  );
  assert.match(
    page,
    /valueLabel="转链点击次数（按小时）"/,
    "新面板必须有独立的 valueLabel 口径说明"
  );
});

test("统计面板平铺：analytics-grid 两列网格 + 整行面板 analytics-span-2 + 窄屏回落单列", () => {
  const page = read("../src/app/admin/(protected)/analytics/page.tsx");
  assert.match(page, /className="analytics-grid"/, "面板必须包进平铺网格");
  const spanCount = (page.match(/analytics-span-2/g) ?? []).length;
  assert.ok(spanCount >= 3, `来源/地域/停留质量等整行面板至少 3 处 span-2，实际 ${spanCount}`);
  // 旧的内联 padding/margin 排版只允许保留在趋势 TrendSection（整行面板）；网格内面板不得再带
  const inlinePanels =
    page.match(/className="panel" style=\{\{ padding: 16, marginBottom: 26 \}\}/g) ?? [];
  assert.equal(inlinePanels.length, 1, "只有趋势 TrendSection 保留内联整行样式");

  const css = read("../src/app/globals.css");
  // 基础规则必须声明两列网格（锚定列数值，防 1fr 退化）；span-2 为整行占位
  assert.match(
    css,
    /\.analytics-grid \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/,
    "globals.css 必须定义 analytics-grid 两列网格"
  );
  assert.match(css, /\.analytics-span-2 \{\s*grid-column: 1 \/ -1;/, "span-2 必须整行占位");
  assert.match(
    css,
    /@media \(max-width: 1000px\) \{\s*\.analytics-grid \{\s*grid-template-columns: 1fr;\s*\}\s*\}/,
    "窄屏必须回落单列"
  );
});

test("stat.ts 提供 statClickHours：kind='click' 逐小时聚合、24 桶补零、失败兜底", () => {
  const stat = read("../src/lib/stat.ts");
  assert.match(stat, /export async function statClickHours\(days = 7\): Promise<StatLoginHours>/);
  assert.match(stat, /WHERE kind = 'click' AND created_at >= \?/, "只聚合转链 click 事件");
  assert.match(stat, /Array\.from\(\{ length: 24 \}/, "补零到 24 桶");
  assert.match(stat, /statClickHours 失败/, "查询失败必须 warn 并兜底，不让后台 500");
});
