import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { shouldFallbackBack } from "../src/components/back-button-logic.ts";

const SITE = "https://xianbao.fun";

test("无历史记录时回退首页", () => {
  assert.equal(shouldFallbackBack(`${SITE}/c/yaya`, 1, SITE), true);
  assert.equal(shouldFallbackBack(`${SITE}/c/yaya`, 0, SITE), true);
  assert.equal(shouldFallbackBack(`${SITE}/c/yaya`, Number.NaN, SITE), true);
});

test("无 referrer、跨站 referrer 或畸形 referrer 时回退首页", () => {
  assert.equal(shouldFallbackBack("", 3, SITE), true);
  assert.equal(shouldFallbackBack("https://other.example/page", 3, SITE), true);
  assert.equal(shouldFallbackBack("not-a-url", 3, SITE), true);
  // 拿不到当前 origin 时按最保守口径回首页
  assert.equal(shouldFallbackBack(`${SITE}/c/yaya`, 3), true);
});

test("同源 referrer 且有历史记录时走 history.back()", () => {
  assert.equal(shouldFallbackBack(`${SITE}/c/yaya`, 3, SITE), false);
  assert.equal(shouldFallbackBack(`${SITE}/`, 2, SITE), false);
});

test("回退控件是客户端组件，不在渲染期访问 window，也不内联脚本", () => {
  const component = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "back-button.tsx"),
    "utf8"
  );
  const notFound = fs.readFileSync(path.join(process.cwd(), "src", "app", "not-found.tsx"), "utf8");
  assert.match(component, /"use client"/);
  assert.match(component, /aria-label="返回上一页"/);
  assert.match(component, /window\.history\.back\(\)/);
  assert.doesNotMatch(component, /dangerouslySetInnerHTML/);
  assert.match(notFound, /<BackButton \/>/);
});
