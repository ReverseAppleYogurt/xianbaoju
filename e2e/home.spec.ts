import { test, expect } from "./fixtures";

test("首页：品牌、信息流与极简结构", async ({ page, errors }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/线报局/);

  const items = page.locator(".list > li");
  await expect(items.first()).toBeVisible();
  expect(await items.count()).toBeGreaterThan(5);

  // 顶栏存在；首页不再挂侧栏
  await expect(page.locator(".masthead")).toContainText("线报局");
  await expect(page.locator(".quick-grid, .aside, .app-card")).toHaveCount(0);

  // 首页零图、单行高密度
  expect(await page.locator(".list img").count()).toBe(0);
  await expect(page.locator(".chan-bar a").first()).toBeVisible();
  await expect(page.locator(".list-toolbar")).toContainText(/共 \d+ 条/);
  expect(errors).toEqual([]);
});

test("详情页：标题、正文与操作区", async ({ page }) => {
  // 不能写死 /p/1：演示数据清理后 id=1 已不存在；取首页第一条真实帖子
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  expect(href).toMatch(/^\/p\/\d+$/);
  await page.goto(href!);
  await expect(page.locator(".post-title")).toBeVisible();
  await expect(page.locator(".post-body")).toBeVisible();
  await expect(page.locator(".post-actions")).toBeVisible();
});

test("搜索：有关键词时显示结果或空态", async ({ page }) => {
  await page.goto("/search?q=%E7%BA%B8%E5%B7%BE");
  const list = page.locator(".list > li");
  const empty = page.locator(".empty");
  await expect(list.first().or(empty)).toBeVisible();
});

test("频道页与排行页可用", async ({ page }) => {
  await page.goto("/c/yaya");
  await expect(page.locator(".list > li").first()).toBeVisible();

  await page.goto("/rank/1h");
  await expect(page.locator(".section-title").first()).toContainText("排行");
  await expect(page.locator(".list > li").first()).toBeVisible();
});

test("未知路径返回 404 页面", async ({ page }) => {
  const res = await page.goto("/this-page-does-not-exist");
  expect(res?.status()).toBe(404);
});
