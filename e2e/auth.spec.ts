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

/** 图形验证码只从「当前浏览器持有的票据 id」读答案，避免并行/残留票据误判。 */
function readCaptchaCode(id: string): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT code FROM captchas WHERE id = ? AND used = 0").get(id) as
      { code?: string } | undefined;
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
    const ticket = await page.context().cookies();
    const id = ticket.find((c) => c.name === "zh_cap")?.value ?? "";
    if (id) code = readCaptchaCode(id) ?? "";
    if (!code) await page.waitForTimeout(100);
  }
  expect(code, "应能从 e2e 库读到图形验证码答案").toMatch(/^[A-Z2-9]{4}$/);
  await page.fill("#captcha", code);
}

const CAPTCHA_COOKIE = "zh_cap";
const SESSION_COOKIE = "zh_user";

/** 读当前浏览器持有的图形验证码票据 id（httpOnly；答案仍只在 e2e.db 的 captchas 表）。 */
async function readCaptchaTicket(page: Page): Promise<string> {
  const jar = await page.context().cookies();
  const id = jar.find((c) => c.name === CAPTCHA_COOKIE)?.value ?? "";
  expect(id, "出图后浏览器应拿到 zh_cap 票据").not.toBe("");
  return id;
}

/** 按票据 id 查 captchas.used；行被下一次出图的清理删掉时返回 undefined。 */
function readCaptchaUsed(id: string): number | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT used FROM captchas WHERE id = ?").get(id) as
      { used?: number } | undefined;
    return row?.used;
  } finally {
    db.close();
  }
}

/** 票据是否仍可用：只有「行还在且 used=0」才算没被消费。
 * 行被下一次出图的清理删掉（insertCaptcha 的 DELETE ... used=1）同样说明已消费；
 * 干净 runner 实测：提交失败后组件重挂载会重新出图，旧行可能已被删除，
 * 所以判据不能依赖物理行存在，只判「这张票据还能不能再被使用」。 */
function captchaTicketStillUsable(id: string): boolean {
  return readCaptchaUsed(id) === 0;
}

/** 注册一个带密码的账号（与既有注册链路同口径），供负向用例复用。 */
async function registerWithPassword(page: Page, email: string, password: string) {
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

  await gotoWithCaptcha(page, `/login?mode=register&sent=1&email=${encodeURIComponent(email)}`);
  await page.fill("#code", mailCode);
  await page.fill("#reg-password", password);
  await page.fill("#reg-confirm", password);
  await page.getByRole("button", { name: "注册并登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  // 服务端把昵称截到 16 字符（actions.ts 的 nickname = email 前缀 .slice(0, 16)）
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0].slice(0, 16));
  // 退出：清 cookie，保证后面三段负向断言都从「未登录」开始
  await page.context().clearCookies();
}

/** 图形验证码被拒后不得签发会话：不能只断言 URL。 */
async function expectCaptchaRejected(page: Page) {
  await expect(page).toHaveURL(/\/login\?.*error=captcha/);
  await expect(page.locator(".notice.warn")).toContainText("图形验证码");
  // 顶栏仍是「登录」而不是昵称；服务端若忽略 captcha 会签发会话并跳到 /favorites
  await expect(page.locator(".masthead")).toContainText("登录");
  const jar = await page.context().cookies();
  expect(
    jar.some((c) => c.name === SESSION_COOKIE),
    "不得签发 zh_user 会话"
  ).toBe(false);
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

  // 顶栏显示昵称（邮箱前缀），登录后才出现浏览足迹入口
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0]);
  await expect(page.locator(".masthead a[href='/footprints']")).toBeVisible();

  // 收藏第一条真实线报（不能写死 /p/1：演示数据清理后可能不存在）
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  expect(href).toMatch(/^\/p\/\d+$/);
  await page.goto(href!);
  const fav = page.getByRole("button", { name: /收藏/ });
  await fav.click();
  await expect(page.getByRole("button", { name: /已收藏/ })).toBeVisible();

  // 刚才打开的详情页应留下足迹（同一用户、同一帖只一条）
  await page.goto("/footprints");
  await expect(page.locator(".list > li")).toHaveCount(1);
  await expect(page.locator(".list > li").first()).toContainText("浏览于");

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

test("用户：图形验证码负向断言（错误码 / 空码 / 重放已消费票据）", async ({ page, errors }) => {
  const email = `cn${Date.now()}@example.com`;
  const password = "Passw0rd-E2E-9";
  const loginUrl = `/login?mode=password&email=${encodeURIComponent(email)}`;
  // 用「已注册 + 密码正确」的账号：服务端一旦完全忽略 captcha 字段，
  // 下面每一段都会直接签发会话，URL / 顶栏 / zh_user 断言同时变红。
  await registerWithPassword(page, email, password);

  // (a) 提交错误图形码（4 位、与该票据答案不同）
  await gotoWithCaptcha(page, loginUrl);
  const wrongTicket = await readCaptchaTicket(page);
  const rightCodeA = await page.locator("#captcha").inputValue();
  const wrongCode = (rightCodeA[0] === "A" ? "B" : "A") + rightCodeA.slice(1);
  expect(wrongCode).not.toBe(rightCodeA);
  await page.fill("#captcha", wrongCode);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expectCaptchaRejected(page);
  expect(captchaTicketStillUsable(wrongTicket), "答错后该票据不得仍可用").toBe(false);

  // (b) 提交空图形码：服务端必须同样消耗票据（captchaRejected 不再短路）
  await gotoWithCaptcha(page, loginUrl);
  const emptyTicket = await readCaptchaTicket(page);
  // #captcha 带 required，浏览器原生校验会拦住空值提交；这里要测服务端校验，先摘掉它
  await page.locator("#captcha").evaluate((el) => el.removeAttribute("required"));
  await page.fill("#captcha", "");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expectCaptchaRejected(page);
  expect(captchaTicketStillUsable(emptyTicket), "空码提交后票据不得仍可用").toBe(false);
  const jarAfterEmpty = await page.context().cookies();
  expect(
    jarAfterEmpty.find((c) => c.name === CAPTCHA_COOKIE)?.value,
    "空图形码提交后票据应解绑"
  ).not.toBe(emptyTicket);

  // (c) 重放同一张已消费票据
  await gotoWithCaptcha(page, loginUrl);
  const replayTicket = await readCaptchaTicket(page);
  const replayCode = await page.locator("#captcha").inputValue();
  await page.fill("#captcha", (replayCode[0] === "A" ? "B" : "A") + replayCode.slice(1));
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expectCaptchaRejected(page);
  expect(captchaTicketStillUsable(replayTicket), "已消费票据不得仍可用").toBe(false);

  // 重新出一张新图，再把「已消费票据」的 id 塞回 httpOnly cookie，用它的正确答案重放
  await gotoWithCaptcha(page, loginUrl);
  const jarNow = await page.context().cookies();
  await page.context().addCookies([
    {
      name: CAPTCHA_COOKIE,
      value: replayTicket,
      domain: new URL(page.url()).hostname,
      path: "/",
      httpOnly: jarNow.find((c) => c.name === CAPTCHA_COOKIE)?.httpOnly ?? true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  await page.fill("#captcha", replayCode);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expectCaptchaRejected(page);

  expect(errors).toEqual([]);
});

test("用户：注册回跳不丢真实邮箱；图形码输错后已填内容不清空", async ({ page, errors }) => {
  const email = `mask${Date.now()}@example.com`;
  const password = "Passw0rd-MASK-9";

  // 真实链路：发码后服务端只回跳带掩码邮箱的 URL（旧 e2e 手动塞全邮箱，漏掉了这个 bug）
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

  const sentUrl = new URL(page.url());
  expect(sentUrl.searchParams.get("email")).toContain("***@");
  sentUrl.searchParams.delete("error");
  sentUrl.searchParams.set("sent", "1");

  const firstImage = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  await page.goto(sentUrl.toString());
  await firstImage;
  const firstTicket = await readCaptchaTicket(page);
  const firstCode = readCaptchaCode(firstTicket);
  expect(firstCode).toMatch(/^[A-Z2-9]{4}$/);

  await page.fill("#code", mailCode);
  await page.fill("#reg-password", password);
  await page.fill("#reg-confirm", password);
  const wrongCode = (firstCode![0] === "A" ? "B" : "A") + firstCode!.slice(1);
  await page.fill("#captcha", wrongCode);

  const refreshed = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  await page.getByRole("button", { name: "注册并登录" }).click();
  await refreshed;

  await expect(page.locator(".notice.warn")).toContainText("图形验证码");
  expect(await page.locator("#code").inputValue()).toBe(mailCode);
  expect(await page.locator("#reg-password").inputValue()).toBe(password);
  expect(await page.locator("#reg-confirm").inputValue()).toBe(password);
  await expect(page.locator("#captcha")).toHaveValue("");

  const secondTicket = await readCaptchaTicket(page);
  const secondCode = readCaptchaCode(secondTicket);
  expect(secondCode).toMatch(/^[A-Z2-9]{4}$/);
  await page.fill("#captcha", secondCode!);
  await page.getByRole("button", { name: "注册并登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0].slice(0, 16));

  expect(errors).toEqual([]);
});

test("用户：邮箱验证码登录在掩码回跳下仍能完成", async ({ page, errors }) => {
  const email = `codec${Date.now()}@example.com`;

  await page.goto("/login?mode=code");
  await page.fill("#email", email);
  await page.getByRole("button", { name: "获取验证码" }).click();
  await page.waitForURL(/sent=1|error=smtp|error=send/);

  let mailCode = "";
  for (let i = 0; i < 20 && !mailCode; i++) {
    mailCode = readLoginCode(email) ?? "";
    if (!mailCode) await page.waitForTimeout(250);
  }
  expect(mailCode).toMatch(/^\d{6}$/);

  const sentUrl = new URL(page.url());
  expect(sentUrl.searchParams.get("email")).toContain("***@");
  sentUrl.searchParams.delete("error");
  sentUrl.searchParams.set("sent", "1");
  await page.goto(sentUrl.toString());

  await page.fill("#code", mailCode);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await expect(page.locator(".masthead")).toContainText(email.split("@")[0].slice(0, 16));

  expect(errors).toEqual([]);
});
