import { test, expect } from "@playwright/test";

/**
 * 视觉回归：默认跳过，执行 `VISUAL=1 npm run e2e:visual` 才跑。
 * 首次运行加 --update-snapshots 生成基线；基线按平台存放（macOS 生成的不适用于 Linux）。
 */
test.skip(!process.env.VISUAL, "设置 VISUAL=1 才跑视觉回归");

const MASK = (page: import("@playwright/test").Page) => [
  page.locator("time"),
  page.locator(".item-meta"),
  page.locator(".live-dot"),
  page.locator(".list-toolbar"),
];

test("首页视觉基线", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".list > li").first()).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page).toHaveScreenshot("home-desktop.png", {
    mask: MASK(page),
    animations: "disabled",
    maxDiffPixelRatio: 0.01,
  });
});

test("详情页视觉基线", async ({ page }) => {
  // 演示数据清理后 /p/1 可能不存在：从首页取第一条真实帖子
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  await page.goto(href!);
  await expect(page.locator(".post-title")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page).toHaveScreenshot("detail-desktop.png", {
    mask: MASK(page),
    animations: "disabled",
    maxDiffPixelRatio: 0.01,
  });
});

test("移动端首页视觉基线", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".list > li").first()).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page).toHaveScreenshot("home-mobile.png", {
    mask: MASK(page),
    animations: "disabled",
    maxDiffPixelRatio: 0.01,
  });
});
