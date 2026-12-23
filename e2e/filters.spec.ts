import { test, expect } from "./fixtures";

/**
 * 列表筛选的浏览器层回归：筛选是无 JS 的 GET 表单，重点验证「提交后条件进入 URL」
 * 与「分页器保留条件」，不需要 JavaScript 参与也能工作。
 *
 * HMR 的 WebSocket 握手失败是 dev 环境已知噪音，过滤后再断言控制台无真实错误。
 */
const realErrors = (errors: string[]) => errors.filter((e) => !e.includes("_next/hmr"));

test("搜索页筛选条字段齐全，提交后条件进入 URL 且搜索词不丢", async ({ page, errors }) => {
  await page.goto("/search?q=%E7%BA%B8%E5%B7%BE");
  const form = page.locator("form.filter-bar");
  await expect(form).toBeVisible();
  await expect(form.locator('select[name="platform"]')).toBeVisible();
  await expect(form.locator('input[name="minPrice"]')).toBeVisible();
  await expect(form.locator('input[name="maxPrice"]')).toBeVisible();
  await expect(form.locator('input[name="coupon"]')).toBeVisible();

  await form.locator('input[name="minPrice"]').fill("10");
  await form.getByRole("button", { name: "筛选" }).click();
  await expect(page).toHaveURL(/minPrice=10/);
  await expect(page).toHaveURL(/q=/);
  await expect(form.getByRole("link", { name: "清除" })).toBeVisible();
  expect(realErrors(errors)).toEqual([]);
});

test("频道页筛选条件写入 URL 且分页器保留", async ({ page, errors }) => {
  await page.goto("/c/yaya");
  const form = page.locator("form.filter-bar");
  await expect(form).toBeVisible();
  await form.locator('input[name="coupon"]').check();
  await form.getByRole("button", { name: "筛选" }).click();
  await expect(page).toHaveURL(/coupon=1/);
  await expect(page.locator('form.filter-bar input[name="coupon"]')).toBeChecked();

  // 分页器把 base 里的 query 拆成 hidden 字段；用 DOM 断言而不真的再导航一次，
  // 避免两次 SSR 累计超过用例超时。无条件断言，避免分页器缺席时静默通过。
  const hidden = page.locator('.pagination form input[type="hidden"][name="coupon"]');
  expect(await hidden.count()).toBeGreaterThan(0);
  await expect(hidden.first()).toHaveValue("1");
  expect(realErrors(errors)).toEqual([]);
});

test("首页排序下拉：提交后条件进入 URL，分页器保留 sort", async ({ page, errors }) => {
  await page.goto("/");
  const form = page.locator("form.filter-bar");
  await expect(form).toBeVisible();
  const sort = form.locator('select[name="sort"]');
  await expect(sort).toBeVisible();
  await expect(sort).toHaveValue("latest");

  await sort.selectOption("priceAsc");
  await form.getByRole("button", { name: "筛选" }).click();
  await expect(page).toHaveURL(/sort=priceAsc/);
  await expect(form.locator('select[name="sort"]')).toHaveValue("priceAsc");

  const hidden = page.locator('.pagination form input[type="hidden"][name="sort"]');
  expect(await hidden.count()).toBeGreaterThan(0);
  await expect(hidden.first()).toHaveValue("priceAsc");
  expect(realErrors(errors)).toEqual([]);
});

test("搜索页时间段筛选：提交后进入 URL 并回显，清除链接不保留日期", async ({ page, errors }) => {
  await page.goto("/search?q=%E7%BA%B8%E5%B7%BE");
  const form = page.locator("form.filter-bar");
  await expect(form).toBeVisible();
  const dateFrom = form.locator('input[name="dateFrom"]');
  const dateTo = form.locator('input[name="dateTo"]');
  await expect(dateFrom).toBeVisible();
  await expect(dateTo).toBeVisible();

  await dateFrom.fill("2026-12-01");
  await dateTo.fill("2026-12-23");
  await form.getByRole("button", { name: "筛选" }).click();

  await expect(page).toHaveURL(/dateFrom=2026-12-01/);
  await expect(page).toHaveURL(/dateTo=2026-12-23/);
  await expect(page).toHaveURL(/q=/);
  await expect(page.locator('form.filter-bar input[name="dateFrom"]')).toHaveValue("2026-12-01");
  await expect(page.locator('form.filter-bar input[name="dateTo"]')).toHaveValue("2026-12-23");

  const clear = page.locator("form.filter-bar").getByRole("link", { name: "清除" });
  await expect(clear).toBeVisible();
  const clearHref = await clear.getAttribute("href");
  expect(clearHref).not.toContain("dateFrom");
  expect(clearHref).not.toContain("dateTo");
  expect(realErrors(errors)).toEqual([]);
});
