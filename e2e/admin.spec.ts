import { test, expect } from "./fixtures";

const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("缺少 ADMIN_PASSWORD：应由 playwright.config.ts 注入");

test("后台：未登录跳转 → 登录 → 概览与关键页可用", async ({ page, errors }) => {
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login/);

  await page.fill("#password", PASSWORD);
  await page.getByRole("button", { name: /进入后台|登录/ }).click();
  await page.waitForURL(/\/admin$/);

  await expect(page.getByText("待审核", { exact: false }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "采集", exact: true })).toBeVisible();

  for (const [path, text] of [
    ["/admin/sources", "采集源"],
    ["/admin/push", "推送通道"],
    ["/admin/ads", "广告位"],
    ["/admin/comments", "评论审核"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByText(text, { exact: false }).first()).toBeVisible();
  }

  expect(errors).toEqual([]);
});

test("后台：错误密码被拒绝", async ({ page }) => {
  await page.goto("/admin/login");
  await page.fill("#password", "definitely-wrong-password");
  await page.getByRole("button", { name: /进入后台|登录/ }).click();
  await expect(page.locator(".notice.warn")).toBeVisible();
});
