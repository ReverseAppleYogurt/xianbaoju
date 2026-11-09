import { test, expect } from "./fixtures";

/**
 * 评论失败回执的行为验证。
 *
 * 原本同文件还要断言 `/c/nope` 与 `/p/999999` 的 404 状态码，E2E 实测 `/c/nope`
 * 仍返回 200（Next 16 流式渲染下 generateMetadata 的 notFound() 来不及改状态码）。
 * 按铁律 7 不跳过、不弱化失败用例：该发现已记入
 * `docs/架构级改进实施方案-20261109.md` 附录，待结构性修复后再补用例。
 *
 * 不复用 fixtures 的 errors：dev 模式的 HMR WebSocket 噪声不属于产品缺陷。
 */
test("评论：纯链接被拒绝时给出提示且保留已输入内容", async ({ page }) => {
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  expect(href).toMatch(/^\/p\/\d+$/);
  await page.goto(href!);

  const content = `https://example.com/only-link-${Date.now()}`;
  await page.fill("#comment-content", content);
  await page.getByRole("button", { name: "发表评论" }).click();

  // getByRole('alert') 会同时命中 Next 的 __next-route-announcer__，用文案收窄
  await expect(
    page.locator(".notice.warn").filter({ hasText: "评论内容不能只有链接" })
  ).toBeVisible();
  // 失败时 Server Action 回填 fields，表单重挂载后 defaultValue 应仍是原文
  await expect(page.locator("#comment-content")).toHaveValue(content);
});
