import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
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

/**
 * 图形验证码同样从库里读答案（答案只存在服务端，cookie 里只有票据 id）。
 * 用 rowid 排序而不是 created_at：同一秒内可能生成多张，时间戳精度只有秒。
 */
function readCaptchaCode(): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare("SELECT code FROM captchas WHERE used = 0 ORDER BY rowid DESC LIMIT 1")
      .get() as { code?: string } | undefined;
    return row?.code;
  } finally {
    db.close();
  }
}

/** 打开页面并等验证码图片真正返回（图没回来之前，cookie 里的票据还没签发） */
async function gotoWithCaptcha(page: Page, url: string) {
  const response = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  await page.goto(url);
  await response;

  let code = "";
  for (let i = 0; i < 20 && !code; i++) {
    code = readCaptchaCode() ?? "";
    if (!code) await page.waitForTimeout(100);
  }
  expect(code, "应能从 e2e 库读到图形验证码答案").toMatch(/^[A-Z2-9]{4}$/);
  await page.fill("#captcha", code);
}

test("用户：邮箱验证码登录 → 收藏 → 收藏页可见", async ({ page, errors }) => {
  const email = `e2e${Date.now()}@example.com`;

  await page.goto("/login?mode=code");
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

test("用户：邮箱+密码注册 → 退出 → 密码登录（含图形验证码）", async ({ page, errors }) => {
  const email = `pwd${Date.now()}@example.com`;
  const password = "Passw0rd-E2E-9";

  // 第一步：注册要先验证邮箱（否则别人可以拿你的邮箱抢先设密码）
  await page.goto("/login?mode=register");
  await page.fill("#email", email);
  await page.getByRole("button", { name: "获取验证码" }).click();
  await page.waitForURL(/sent=1|error=smtp|error=send/);

  let mailCode = "";
  for (let i = 0; i < 20 && !mailCode; i++) {
    mailCode = readLoginCode(email) ?? "";
    if (!mailCode) await page.waitForTimeout(250);
  }
  expect(mailCode).toMatch(/^\d{6}$/);

  // 第二步：邮箱验证码 + 密码 + 图形验证码
  await gotoWithCaptcha(page, `/login?mode=register&sent=1&email=${encodeURIComponent(email)}`);
  await page.fill("#code", mailCode);
  await page.fill("#reg-password", password);
  await page.fill("#reg-confirm", password);
  await page.getByRole("button", { name: "注册并登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0]);

  // 退出：直接清 cookie，避免依赖顶栏交互细节
  await page.context().clearCookies();

  // 密码错误必须被拒（证明密码真的参与校验，而不是只要图形码对就放行）
  await gotoWithCaptcha(page, "/login");
  await page.fill("#email", email);
  await page.fill("#password", "Wrong-Passw0rd-1");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL(/error=credential/);
  await expect(page.locator(".notice.warn")).toBeVisible();

  // 密码正确 → 登录成功
  await gotoWithCaptcha(page, `/login?mode=password&email=${encodeURIComponent(email)}`);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0]);

  expect(errors).toEqual([]);
});
