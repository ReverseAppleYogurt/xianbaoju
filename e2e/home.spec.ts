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

test("首页右侧热门排行：前 10 条与窗口切换", async ({ page, errors }) => {
  await page.goto("/");
  const rail = page.locator(".home-rail");
  await expect(rail).toBeVisible();
  await expect(rail.locator(".panel-title")).toContainText("热门排行");
  await expect(rail.locator(".tab")).toHaveCount(3);

  // 榜首数量跟随真实数据：库里不足 10 条时按实际条数断言，不写死 10 制造假红
  const res = await page.request.get("/api/rank?window=1h");
  expect(res.ok()).toBeTruthy();
  const { items } = (await res.json()) as { items: unknown[] };
  await expect(rail.locator(".rank-list > li")).toHaveCount(Math.min(10, items.length));

  const first = rail.locator(".rank-list > li a").first();
  await expect(first).toHaveAttribute("href", /^\/p\/\d+$/);
  await rail.getByRole("button", { name: "三小时排行" }).click();
  await expect(rail.locator(".tab.active")).toContainText("三小时排行");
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

test("搜索：无匹配关键词显示确定性空态", async ({ page, errors }) => {
  // 用时间戳保证库里绝无匹配；不依赖「纸巾」等可能被采集进来的词，消除 or() 弱断言的数据竞态
  const noHit = `__e2e_empty_${Date.now()}__`;
  await page.goto(`/search?q=${encodeURIComponent(noHit)}`);
  await expect(page.locator(".empty")).toContainText("没有找到相关线报");
  await expect(page.locator(".list > li")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("搜索：命中关键词显示结果列表", async ({ page, errors }) => {
  // 取首页首条帖子的纯标题文本做关键词：必须排除「置顶」标记(i.pinned-flag)与
  // 频道票戳(b.prefix)——二者不在 FTS 索引列(仅 title/platform/content)，
  // 若混进取词会导致搜不到而稳定假阴性。
  await page.goto("/");
  const title = await page
    .locator(".list > li a .item-title")
    .first()
    .evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("i.pinned-flag, b.prefix").forEach((n) => n.remove());
      return (clone.textContent ?? "").trim();
    });
  const match = title.match(/[\u4e00-\u9fa5a-zA-Z0-9]{2,}/);
  expect(match, `首条标题应有可搜索词：${title}`).not.toBeNull();
  await page.goto(`/search?q=${encodeURIComponent(match![0].slice(0, 4))}`);
  await expect(page.locator(".list > li").first()).toBeVisible();
  expect(errors).toEqual([]);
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

test("回到顶部：滚动后固定显示，点击回到页面顶部", async ({ page, errors }) => {
  await page.goto("/");
  const button = page.locator(".back-to-top");
  await expect(button).toHaveCount(1);
  await expect(button).toHaveAttribute("aria-label", "回到顶部");
  await expect(button).toBeHidden();

  // hydration 完成时机在不同构建模式下不同：反复滚动直到组件响应，避免测到 SSR 空壳
  await expect
    .poll(
      async () => {
        await page.evaluate(() => {
          window.scrollTo(0, 0);
          window.scrollTo(0, 1200);
        });
        return button.getAttribute("data-visible");
      },
      { timeout: 15_000 }
    )
    .toBe("1");
  await expect(button).toBeVisible();
  await expect(button).toHaveCSS("position", "fixed");
  await expect(button).toHaveCSS("right", "18px");
  await expect(button).toHaveCSS("bottom", "18px");

  await button.click();
  await expect
    .poll(() => page.evaluate(() => window.scrollY), { timeout: 10_000 })
    .toBeLessThan(100);
  await expect(button).toBeHidden();
  expect(errors).toEqual([]);
});
