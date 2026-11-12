import { test, expect } from "./fixtures";

const themeCookie = async (page: import("@playwright/test").Page) =>
  (await page.context().cookies()).find((c) => c.name === "theme")?.value;

test("主题：暗黑模式切换并持久化", async ({ page }) => {
  await page.goto("/");

  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /暗\s*黑/ }).click();
  await expect(page.locator("body")).toHaveClass(/dark-theme/);

  await page.reload();
  await expect(page.locator("body")).toHaveClass(/dark-theme/);

  // 复位，避免污染同项目其他用例
  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /默\s*认/ }).click();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
});

test("上班模式：快捷键进入后仍是正常站点外观，且能切回", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  // 2026-11-13 产品定义：不再伪装成空白新标签页，标题保持站点标题
  await expect(page).toHaveTitle(/线报局/);
  await expect(page.locator("main")).toBeVisible();

  await page.keyboard.press("Control+Shift+H");
  await expect(page).toHaveTitle(/线报局/);
  // 只验 title 会被 React metadata 的提交骗绿：真正切回必须同时落 DOM、cookie 与刷新态
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  await expect(page.locator(".work-curtain")).toBeHidden();
  expect(await themeCookie(page)).toBe("light-theme");
  const iconHref = await page.evaluate(
    () => document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute("href") ?? null
  );
  expect(iconHref === null || !iconHref.startsWith("data:,")).toBe(true);

  await page.reload();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
});

test("上班模式：SSR 带伪装 cookie 时可用退出按钮切回", async ({ page, context }) => {
  await context.addCookies([
    { name: "theme", value: "work-theme", domain: "127.0.0.1", path: "/" },
  ]);
  await page.goto("/");
  await expect(page.locator("body")).toHaveClass(/work-theme/);

  // 站点内容保持可见，返回条必须看得见、点得着、可访问名可读
  await expect(page.locator("main")).toBeVisible();
  const exitButton = page.getByRole("button", { name: "退出上班模式" });
  await expect(exitButton).toBeVisible();
  await exitButton.click();

  await expect(page.locator("body")).toHaveClass(/light-theme/);
  await expect(page.locator(".work-curtain")).toBeHidden();
  expect(await themeCookie(page)).toBe("light-theme");
  await page.reload();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
});

test("上班模式：主题菜单开启后仍可用退出按钮切回", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);

  await page.getByRole("button", { name: "切换主题" }).click();
  await page.getByRole("button", { name: /上\s*班/ }).click();
  await expect(page.locator("body")).toHaveClass(/work-theme/);

  await page.getByRole("button", { name: "退出上班模式" }).click();
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  expect(await themeCookie(page)).toBe("light-theme");
});

test("上班模式：Esc 与输入法占用组合键时仍能脱困", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).toHaveClass(/light-theme/);

  // 中文输入法激活时 e.key 是 "Process"，物理键码仍是 KeyH
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Process",
        code: "KeyH",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      })
    );
  });
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).toHaveClass(/light-theme/);
  expect(await themeCookie(page)).toBe("light-theme");
});
