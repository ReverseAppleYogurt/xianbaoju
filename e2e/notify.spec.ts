import { test, expect } from "./fixtures";

/**
 * 用户级推送订阅的浏览器层回归。
 *
 * 现有 3 张视觉基线只覆盖首页 / 详情页，本轮新增的「推送规则」设置页与
 * 频道页「订阅本频道」按钮没有任何浏览器层断言；这里用无截图的存在性用例
 * 补上，避免为新增 UI 引入平台相关的 png 基线。
 */
// 不使用 errors fixture：e2e-server 是 next dev，HMR 的 WebSocket 握手失败是
// 已知环境噪音（allowedDevOrigins 未配置），与页面本身无关，会让断言假红。
test("推送设置页：规则区与浏览器推送入口可见", async ({ page }) => {
  const res = await page.goto("/settings/notify");
  expect(res?.status()).toBe(200);
  await expect(page.locator(".section-title").first()).toContainText("推送设置");
  await expect(page.getByText("推送规则", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "开启浏览器推送" })).toBeVisible();
});

test("频道页：订阅本频道按钮与频道标识齐全", async ({ page }) => {
  const res = await page.goto("/c/yaya");
  expect(res?.status()).toBe(200);
  await expect(page.locator(".list > li").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /订阅本频道|已订阅/ })).toBeVisible();
  await expect(page.locator('input[name="slug"][value="yaya"]')).toHaveCount(1);
});
