import { test, expect } from "./fixtures";

const themeCookie = async (page: import("@playwright/test").Page) =>
  (await page.context().cookies()).find((c) => c.name === "theme")?.value;

test.describe("上班模式：客户端 JS 不可用时", () => {
  test.use({ javaScriptEnabled: false });

  test("SSR 正常站点外观 + 返回条，退出入口不需要 hydration 也能脱困", async ({
    page,
    context,
  }) => {
    await context.addCookies([
      { name: "theme", value: "work-theme", domain: "127.0.0.1", path: "/" },
    ]);
    await page.goto("/");
    await expect(page.locator("body")).toHaveClass(/work-theme/);
    await expect(page.locator(".work-curtain")).toBeVisible();
    await expect(page.locator("main")).toBeVisible();

    const exit = page.locator(".work-exit");
    await expect(exit).toBeVisible();
    await exit.click();

    await expect(page.locator("body")).toHaveClass(/light-theme/);
    expect(await themeCookie(page)).toBe("light-theme");
    await page.reload();
    await expect(page.locator(".work-curtain")).toBeHidden();
  });
});

test("上班模式：body class 被 React 覆盖后正常站点内容仍可见、仍可退出", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(400);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator(".work-curtain")).toBeVisible();

  // React 19 托管 <body className>，后续提交可能把类名改回 SSR 值；
  // 此时伪装不能凭空消失，脱困判定也不能跟着失效。
  await page.evaluate(() => {
    document.body.className = "light-theme";
  });

  await expect(page.locator(".work-curtain")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "work-theme");

  await page.keyboard.press("Escape");
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  expect(await themeCookie(page)).toBe("light-theme");
  await expect(page.locator(".work-curtain")).toBeHidden();
});

test("主题三态：html data-theme / body class / cookie 始终一致", async ({ page }) => {
  let themeApiCalls = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/theme")) themeApiCalls += 1;
  });

  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /上\s*班/ }).click();

  await expect(page.locator("html")).toHaveAttribute("data-theme", "work-theme");
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  expect(await themeCookie(page)).toBe("work-theme");
  await expect(page.locator(".work-curtain")).toBeVisible();

  await page.locator(".work-exit").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light-theme");
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  expect(await themeCookie(page)).toBe("light-theme");
  // JS 正常时必须是「即时切换」：不能悄悄退化成 303 服务端兜底还全绿
  expect(themeApiCalls).toBe(0);
});

test("上班模式：cookie 写入静默失败时退出链接仍走服务端兜底", async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, "cookie", {
      configurable: true,
      get: () => "",
      set: () => {},
    });
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(400);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator(".work-curtain")).toBeVisible();

  await page.locator(".work-exit").click();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  await expect(page.locator(".work-curtain")).toBeHidden();
  expect((await context.cookies()).find((c) => c.name === "theme")?.value).toBe("light-theme");
});

test("主题三态：暗黑 → 上班 → 默认，刷新后仍是默认", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /暗\s*黑/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark-theme");
  await expect(page.locator("body")).toHaveClass(/dark-theme/);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "work-theme");
  await expect(page.locator(".work-curtain")).toBeVisible();

  await page.locator(".work-exit").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light-theme");
  await expect(page.locator(".work-curtain")).toBeHidden();
  await page.reload();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  await expect(page.locator(".work-curtain")).toBeHidden();
});

test("上班模式：SSR 带 cookie 首访仍是正常站点外观（不是空白新标签页）", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { name: "theme", value: "work-theme", domain: "127.0.0.1", path: "/" },
  ]);
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await expect(page).toHaveTitle(/线报局/);
  await expect(page.locator("main")).toBeVisible();
  // 返回条是右下角的小条，不能再铺满视口盖住信息流 / 导航
  const box = await page.locator(".work-curtain").boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeLessThan(320);
  expect(box!.height).toBeLessThan(120);
  // 站点主内容必须仍然可见：这是「上班主题应该是正常站点」的核心回归
  await expect(page.locator("main")).toBeVisible();
  await page.locator(".work-exit").click();
  await expect(page).toHaveTitle(/线报局/);
});

test("上班模式：返回条回跳当前站内页面（后台不再被踢回首页）", async ({ page, context }) => {
  await context.addCookies([
    { name: "theme", value: "work-theme", domain: "127.0.0.1", path: "/" },
  ]);
  await page.goto("/about");
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  const href = await page.locator(".work-exit").getAttribute("href");
  expect(href).toContain("/api/theme?next=");
  expect(decodeURIComponent(href!.split("next=")[1])).toBe("/about");
});

test("暗黑主题：body class 被 React 覆盖后配色不丢", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /暗\s*黑/ }).click();
  await expect(page.locator("html")).toHaveClass(/dark-theme/);

  // html.className 由非托管引导脚本维护，React 只可能改回 body.className
  await page.evaluate(() => {
    document.body.className = "light-theme";
  });
  const paper = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--paper").trim()
  );
  expect(paper).toBe("#1c1a17");
});
