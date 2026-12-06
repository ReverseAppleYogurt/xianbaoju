import { test, expect } from "./fixtures";

/**
 * E2E 环境不注入 QQ/微博凭证：第三方入口必须整体隐藏，且 start/callback 直接 404。
 * 一旦某次本地把真实凭证带进 e2e-server，本用例应失败并提醒隔离 env。
 */
test("未配置凭证时第三方登录入口与路由均不可用", async ({ page, errors }) => {
  await page.goto("/login");
  await expect(page.locator(".oauth-login")).toHaveCount(0);
  await expect(page.locator("a[href^='/api/auth/']")).toHaveCount(0);

  for (const provider of ["qq", "weibo"]) {
    const start = await page.request.get(`/api/auth/${provider}/start`, { maxRedirects: 0 });
    expect(start.status()).toBe(404);
    const callback = await page.request.get(`/api/auth/${provider}/callback?code=x&state=y`, {
      maxRedirects: 0,
    });
    expect(callback.status()).toBe(404);
  }
  expect(errors).toEqual([]);
});
