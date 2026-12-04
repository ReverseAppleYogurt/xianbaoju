import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BACK_TO_TOP_THRESHOLD, shouldShowBackToTop } from "../src/components/back-to-top-logic.ts";

test("首屏与阈值处不显示回到顶部按钮", () => {
  assert.equal(shouldShowBackToTop(0), false);
  assert.equal(shouldShowBackToTop(100), false);
  assert.equal(shouldShowBackToTop(BACK_TO_TOP_THRESHOLD), false);
});

test("滚动超过阈值后显示，回到顶部附近隐藏", () => {
  assert.equal(shouldShowBackToTop(BACK_TO_TOP_THRESHOLD + 1), true);
  assert.equal(shouldShowBackToTop(1200), true);
  assert.equal(shouldShowBackToTop(BACK_TO_TOP_THRESHOLD - 1), false);
});

test("负向回弹与异常滚动值不显示", () => {
  assert.equal(shouldShowBackToTop(-20), false);
  assert.equal(shouldShowBackToTop(Number.NaN), false);
  assert.equal(shouldShowBackToTop(Number.POSITIVE_INFINITY), false);
});

test("组件只在客户端订阅滚动，样式固定在右下角且已挂进站点布局", () => {
  const component = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "back-to-top.tsx"),
    "utf8"
  );
  const css = fs.readFileSync(path.join(process.cwd(), "src", "app", "globals.css"), "utf8");
  const layout = fs.readFileSync(
    path.join(process.cwd(), "src", "app", "(site)", "layout.tsx"),
    "utf8"
  );

  assert.match(component, /"use client"/);
  assert.match(component, /useSyncExternalStore/);
  assert.match(component, /addEventListener\("scroll"/);
  assert.match(component, /aria-label="回到顶部"/);
  assert.doesNotMatch(component, /dangerouslySetInnerHTML/);
  assert.match(css, /\.back-to-top\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /\.back-to-top\[data-visible="0"\]\s*\{\s*display:\s*none/);
  assert.match(layout, /<BackToTop \/>/);
});
