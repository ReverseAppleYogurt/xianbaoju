import { test, expect } from "./fixtures";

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

test("上班模式：快捷键伪装成新标签页", async ({ page }) => {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);

  await page.keyboard.press("Control+Shift+H");
  await expect(page.locator("body")).toHaveClass(/work-theme/);
  await expect(page).toHaveTitle("新标签页");

  await page.keyboard.press("Control+Shift+H");
  await expect(page).toHaveTitle(/线报局/);
});
