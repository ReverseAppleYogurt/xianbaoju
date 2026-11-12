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

/**
 * 2026-11-11 线上故障回归：首页能打开，点任意站内链接却整页落到 error boundary
 * （「线报局暂时不可用 / 服务端出现异常」）。根因是软导航时 Turbopack 动态加载 chunk
 * 被 CSP Trusted Types 拦掉。这里必须走**客户端路由点击**——page.goto 是硬导航，
 * 走不到那条代码路径，测不出问题。
 */
test("站内软导航：点频道链接不会落到错误页", async ({ page, errors }) => {
  await page.goto("/");
  const chan = page.locator(".chan-bar a").first();
  const href = await chan.getAttribute("href");
  expect(href).toMatch(/^\/c\/[\w-]+$/);

  await chan.click();
  await page.waitForURL(`**${href}`, { timeout: 15_000 });

  await expect(page.locator(".list > li").first()).toBeVisible();
  await expect(page.locator("text=线报局暂时不可用")).toHaveCount(0);
  await expect(page.locator("text=页面渲染失败")).toHaveCount(0);
  expect(errors).toEqual([]);
});
