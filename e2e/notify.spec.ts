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
  // 关闭入口必须和开启入口一起存在，否则用户只能去浏览器设置里盲关
  await expect(page.getByRole("button", { name: "关闭浏览器推送" })).toBeVisible();
  // 「规则」后接 `?` 兼容新旧文案（旧：删掉最后一条会恢复全量；新：删掉最后一条规则?会恢复全量）
  await expect(page.getByText(/删掉最后一条规则?会恢复全量/)).toBeVisible();
  // 删掉「站长通道」告知文案即视为回归：默认配置下不告知会让订阅静默失效
  await expect(page.getByText(/需站长在后台启用 Web Push 通道/)).toBeVisible();
});

test("频道页：订阅本频道按钮与频道标识齐全", async ({ page }) => {
  const res = await page.goto("/c/yaya");
  expect(res?.status()).toBe(200);
  await expect(page.locator(".list > li").first()).toBeVisible();
  // 未登录态必须明确写「登录后订阅本频道」，不能假装已订阅
  await expect(page.getByRole("button", { name: "登录后订阅本频道" })).toBeVisible();
  await expect(page.locator('input[name="slug"][value="yaya"]')).toHaveCount(1);
  // 回跳要保留分页：分页组件自己也有一个 name=page 的数字输入框，
  // 这里只断言订阅表单里的 hidden page，删掉即视为回归
  await expect(page.locator('input[type="hidden"][name="page"]')).toHaveCount(1);
});

test("使用帮助页：顶部帮助入口与推送设置直达链接可见", async ({ page }) => {
  const res = await page.goto("/help");
  expect(res?.status()).toBe(200);
  await expect(page.locator(".section-title").first()).toContainText("使用帮助");
  await expect(page.getByRole("link", { name: "帮助", exact: true })).toBeVisible();
  const toSettings = page.getByRole("link", { name: "推送设置", exact: true }).first();
  await expect(toSettings).toBeVisible();
  await expect(toSettings).toHaveAttribute("href", "/settings/notify");
  // 删规则会恢复全量是用户最容易踩的坑，帮助页必须写清
  await expect(page.getByText(/删光最后一条会变成/)).toBeVisible();
});
