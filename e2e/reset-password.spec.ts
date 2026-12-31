import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * 找回密码真机链路：不依赖 SMTP，直接从 e2e.db 读 purpose=reset 的验证码。
 * 与 auth.spec.ts 同口径：验证码/图形码答案只留服务端，不进 URL。
 */
function readCode(email: string, purpose: "login" | "reset"): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    // 验证码落库为 HMAC 摘要，e2e 专用明文镜像表仅在 E2E_PLAIN_LOGIN_CODES=1 时由服务端写入
    const row = db
      .prepare(
        "SELECT code FROM login_codes_e2e_plain WHERE email = ? AND purpose = ? ORDER BY rowid DESC LIMIT 1"
      )
      .get(email, purpose) as { code?: string } | undefined;
    return row?.code;
  } finally {
    db.close();
  }
}

/** 从 zh_cap cookie 原始值取 captchas.id：票据带类型前缀（g./m.；历史 g: 经 Next
 * ResponseCookies encodeURIComponent 后可能显示为 g%3A），先 decodeURIComponent
 * 再剥离 [gm][.:]；非法转义保持原样，旧无前缀票据兼容。 */
function captchaRowId(raw: string): string {
  let value = raw;
  try {
    value = decodeURIComponent(raw);
  } catch {
    /* 非法 % 序列保持原样 */
  }
  return value.replace(/^[gm][.:]/, "");
}

function readCaptchaCode(id: string): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare("SELECT code FROM captchas WHERE id = ? AND used = 0")
      .get(captchaRowId(id)) as { code?: string } | undefined;
    return row?.code;
  } finally {
    db.close();
  }
}

async function waitForCaptcha(page: Page): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const jar = await page.context().cookies();
    const id = jar.find((c) => c.name === "zh_cap")?.value ?? "";
    const code = id ? (readCaptchaCode(id) ?? "") : "";
    if (code) return code;
    await page.waitForTimeout(100);
  }
  throw new Error("应能从 e2e 库读到图形验证码答案");
}

async function gotoWithCaptcha(page: Page, url: string) {
  const response = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  await page.goto(url);
  await response;
  await page.fill("#captcha", await waitForCaptcha(page));
}

async function pollCode(page: Page, email: string, purpose: "login" | "reset"): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const code = readCode(email, purpose) ?? "";
    if (/^\d{6}$/.test(code)) return code;
    await page.waitForTimeout(200);
  }
  throw new Error(`未读到 ${purpose} 验证码`);
}

async function loginWithPassword(page: Page, email: string, password: string) {
  await gotoWithCaptcha(page, "/login?mode=password");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

test("忘记密码：验证码可重置密码，旧密码与旧会话同时失效", async ({ page, errors }) => {
  const email = `reset-e2e-${Date.now()}@example.com`;
  const oldPassword = "OldPassw0rd-E2E";
  const newPassword = "NewPassw0rd-E2E";

  // 1) 通过既有注册链路拿到一个带密码的账号
  // 注册第一步没有图形码（与 auth.spec.ts 同口径），不要等 /api/captcha
  await page.goto("/login?mode=register");
  await page.fill("#email", email);
  await page.getByRole("button", { name: "获取验证码" }).click();
  await page.waitForURL(/sent=1|error=smtp|error=send/);
  const loginCode = await pollCode(page, email, "login");
  await gotoWithCaptcha(page, `/login?mode=register&sent=1&email=${encodeURIComponent(email)}`);
  await page.fill("#code", loginCode);
  await page.fill("#reg-password", oldPassword);
  await page.fill("#reg-confirm", oldPassword);
  await page.getByRole("button", { name: "注册并登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));

  const jar = await page.context().cookies();
  const oldSession = jar.find((c) => c.name === "zh_user")?.value ?? "";
  expect(oldSession, "注册后应持有旧会话").not.toBe("");
  await page.context().clearCookies();

  // 2) 登录页的「忘记密码？」入口可达
  await page.goto("/login?mode=password");
  const response = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  await page.getByRole("link", { name: "忘记密码？" }).click();
  await response;
  await expect(page).toHaveURL(/\/reset-password/);

  // 3) 申请重置码：未配 SMTP 时生产逻辑跳 error=smtp，但验证码已落库
  await page.fill("#email", email);
  await page.fill("#captcha", await waitForCaptcha(page));
  await page.getByRole("button", { name: "获取重置验证码" }).click();
  await page.waitForURL(/sent=1|error=smtp|error=send/);
  const resetCode = await pollCode(page, email, "reset");
  expect(resetCode).not.toBe(loginCode);

  // 4) 验证码 + 新密码提交
  await gotoWithCaptcha(page, "/reset-password?sent=1");
  await page.fill("#reset-code", resetCode);
  await page.fill("#reset-password", newPassword);
  await page.fill("#reset-confirm", newPassword);
  await page.getByRole("button", { name: "设置新密码" }).click();
  await page.waitForURL(/\/login\?mode=password&reset=1/);
  await expect(page.locator(".notice")).toContainText("密码已重置");

  // 5) 旧密码被拒，新密码可登录
  await loginWithPassword(page, email, oldPassword);
  await page.waitForURL(/error=credential/);
  await loginWithPassword(page, email, newPassword);
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));

  // 6) 重置前的 zh_user 不能再用（epoch 吊销），必须被踢回登录页
  await page.context().clearCookies();
  const baseURL = `http://127.0.0.1:${process.env.E2E_PORT || 3200}/`;
  await page
    .context()
    .addCookies([
      { name: "zh_user", value: oldSession, url: baseURL, httpOnly: true, sameSite: "Lax" },
    ]);
  await page.goto("/favorites");
  await expect(page).toHaveURL(/\/login/);
  expect(errors, `浏览器控制台报错：\n${errors.join("\n")}`).toEqual([]);
});
