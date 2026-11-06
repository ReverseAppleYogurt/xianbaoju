import { test, expect } from "./fixtures";

test("移动端：抽屉侧栏可打开并跳转频道", async ({ page, errors }) => {
  await page.goto("/");

  await page.getByRole("button", { name: "打开菜单" }).click();
  await expect(page.locator("body")).toHaveClass(/nav-open/);

  await page.locator(".sidebar a.side-link").nth(1).click();
  await page.waitForURL(/\/c\//);
  await expect(page.locator(".list > li").first()).toBeVisible();

  expect(errors).toEqual([]);
});
