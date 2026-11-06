import path from "node:path";
import Database from "better-sqlite3";
import { test, expect } from "./fixtures";

/**
 * 验证码在 URL 里回显是安全红线，生产/本地 e2e 都不放开。
 * 这里直接读 e2e 专用库拿验证码，既能跑通「登录 → 收藏」链路，
 * 又不依赖 SMTP，也不需要改生产登录逻辑。
 */
function readLoginCode(email: string): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare("SELECT code FROM login_codes WHERE email = ? ORDER BY id DESC LIMIT 1")
      .get(email) as { code?: string } | undefined;
    return row?.code;
  } finally {
    db.close();
  }
}

test("用户：邮箱验证码登录 → 收藏 → 收藏页可见", async ({ page, errors }) => {
  const email = `e2e${Date.now()}@example.com`;

  await page.goto("/login");
  await page.fill("#email", email);
  await page.getByRole("button", { name: "获取验证码" }).click();

  // 未配 SMTP 时生产逻辑会跳 error=smtp，但验证码已经落库（这是预期行为）
  await page.waitForURL(/sent=1|error=smtp|error=send/);

  let code = "";
  for (let i = 0; i < 20 && !code; i++) {
    code = readLoginCode(email) ?? "";
    if (!code) await page.waitForTimeout(250);
  }
  expect(code).toMatch(/^\d{6}$/);

  // error=smtp 时页面仍停在「获取验证码」表单，需要手动进入已发码态才能填验证码
  await page.goto(`/login?sent=1&email=${encodeURIComponent(email)}`);
  await page.fill("#code", code);
  await page.getByRole("button", { name: "登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));

  // 顶栏显示昵称（邮箱前缀）
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0]);

  // 收藏第一条真实线报（不能写死 /p/1：演示数据清理后可能不存在）
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  expect(href).toMatch(/^\/p\/\d+$/);
  await page.goto(href!);
  const fav = page.getByRole("button", { name: /收藏/ });
  await fav.click();
  await expect(page.getByRole("button", { name: /已收藏/ })).toBeVisible();

  await page.goto("/favorites");
  await expect(page.locator(".list > li").first()).toBeVisible();
  await expect(page.locator(".list > li")).toHaveCount(1);

  expect(errors).toEqual([]);
});
