import { expect, test } from "./fixtures";

/**
 * 浏览器层 XSS 回归：用项目自带的 errors fixture 收集控制台错误，
 * 只断言「注入内容没有变成 DOM / 没有执行」。
 * CSP 响应头与 nonce 一致性由 tests/api-contract.test.ts 在生产 next start 下断言，
 * 这里不设任何条件跳过（dev 模式下这两个用例也必须能跑）。
 */
const PAYLOAD = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';

test("搜索关键词里的脚本片段不会成为 DOM 或执行", async ({ page, errors }) => {
  const res = await page.goto(`/search?q=${encodeURIComponent(PAYLOAD)}`);
  expect(res?.status()).toBe(200);
  await page.waitForLoadState("domcontentloaded");
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss ?? null)).toBeNull();
  expect(await page.locator('img[src="x"]').count()).toBe(0);
  expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);
  expect(await page.locator('a[href^="data:text/html"]').count()).toBe(0);
  expect(errors).toEqual([]);
});

test("CSP 违规上报端点可用且不回显报告体", async ({ request }) => {
  const res = await request.post("/api/csp-report", {
    data: { "csp-report": { "violated-directive": "script-src" } },
  });
  expect(res.status()).toBe(204);
  expect(await res.text()).toBe("");
});

test("图片代理不接受未签名的外链", async ({ request }) => {
  const res = await request.get("/api/img?u=https%3A%2F%2Fexample.com%2Fa.png&s=bad");
  expect(res.status()).toBeGreaterThanOrEqual(400);
});

test("详情页正文在 CSP/TT 下正常渲染", async ({ page, request }) => {
  const sitemap = await (await request.get("/sitemap.xml")).text();
  const id = /\/p\/(\d+)<\/loc>/.exec(sitemap)?.[1];
  expect(id).toBeTruthy();
  await page.goto(`/p/${id}`);
  await expect(page.locator("body")).toContainText(/评论|来源|作者|次转链/);
});
