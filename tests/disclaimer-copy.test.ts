import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/** /about 与 /about/terms 免责声明文案契约：关键免责锚点被删改即视为回归。 */
const here = dirname(fileURLToPath(import.meta.url));
const about = readFileSync(join(here, "../src/app/(site)/about/page.tsx"), "utf8");
const terms = readFileSync(join(here, "../src/app/(site)/about/terms/page.tsx"), "utf8");

test("about#disclaimer：来源/时效/交易/返佣/用户内容/侵权六项锚点齐全", () => {
  for (const anchor of [
    "信息来源",
    "时效与准确性",
    "不参与交易",
    "推广链接与返佣",
    "用户内容",
    "侵权处理",
    "请以下单页实时展示为准",
    "可能获得少量佣金",
    "cjx8.com",
  ]) {
    assert.ok(about.includes(anchor), `about 页免责声明缺少锚点：${anchor}`);
  }
});

test("about/terms：来源与免责段落保留联盟返佣披露与时效免责，且无 markdown 星号残留", () => {
  for (const anchor of [
    "cjx8.com",
    "联盟推广链接",
    "可能获得少量佣金",
    "请以下单页实时展示为准",
    "不代表本站立场",
    "按「现状」提供服务",
  ]) {
    assert.ok(terms.includes(anchor), `terms 页缺少锚点：${anchor}`);
  }
  assert.doesNotMatch(terms, /\*\*[^*]+\*\*/, "terms 页不得残留 markdown 星号（应使用 <strong>）");
});
