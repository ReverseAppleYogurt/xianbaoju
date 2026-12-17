import path from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * 评论失败回执的行为验证。
 *
 * `/p/999999` 的状态码断言在代理层预判落地后恢复；`/c/nope` 仍受
 * Next 16 流式渲染影响（generateMetadata 的 notFound() 来不及改状态码），
 * 该发现已记入 `docs/架构级改进实施方案-20261109.md` 附录，待结构性修复后再补用例。
 *
 * 不复用 fixtures 的 errors：dev 模式的 HMR WebSocket 噪声不属于产品缺陷。
 */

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

/** 按当前浏览器持有的 zh_cap 票据读答案，避免并行/残留票据导致猜错图。 */
function readCaptchaCode(ticket: string): string | undefined {
  const dbPath = path.join(process.cwd(), "data", "e2e.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare("SELECT code FROM captchas WHERE id = ? AND used = 0")
      .get(captchaRowId(ticket)) as { code?: string } | undefined;
    return row?.code;
  } finally {
    db.close();
  }
}

async function captchaTicket(page: Page): Promise<string> {
  const jar = await page.context().cookies();
  return jar.find((c) => c.name === "zh_cap")?.value ?? "";
}

async function gotoWithCaptcha(page: Page, url: string) {
  const response = page.waitForResponse((r) => r.url().includes("/api/captcha"), {
    timeout: 20_000,
  });
  // 详情页是 force-dynamic 流式渲染，首页还挂着 SSE；默认 waitUntil=load 会被
  // 取消的待定请求连累成 net::ERR_ABORTED。只等 DOMContentLoaded，并对框架层
  // 偶发的导航取消做一次有界重试，业务断言一条都不放宽。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      break;
    } catch (error) {
      const aborted = error instanceof Error && /ERR_ABORTED/.test(error.message);
      if (!aborted || attempt === 1) throw error;
    }
  }
  await response;
  await expect(page.locator("#comment-content")).toBeVisible();

  let ticket = "";
  let code = "";
  for (let i = 0; i < 20 && !code; i++) {
    ticket = await captchaTicket(page);
    if (ticket) code = readCaptchaCode(ticket) ?? "";
    if (!code) await page.waitForTimeout(100);
  }
  expect(ticket, "出图后浏览器应拿到 zh_cap 票据").not.toBe("");
  expect(code, "应能从 e2e 库读到图形验证码答案").toMatch(/^[A-Z2-9]{4}$/);
  await page.fill("#captcha", code);
}

test("不存在的线报 id 返回真正的 404 状态码", async ({ page }) => {
  const res = await page.request.get("/p/999999");
  expect(res.status()).toBe(404);
});

test("评论：纯链接被拒绝时给出提示且保留已输入内容", async ({ page }) => {
  await page.goto("/");
  const href = await page.locator(".list > li a").first().getAttribute("href");
  expect(href).toMatch(/^\/p\/\d+$/);
  await gotoWithCaptcha(page, href!);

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
