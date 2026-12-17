import path from "node:path";
import Database from "better-sqlite3";
import { test, expect } from "./fixtures";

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

/** 按当前浏览器 zh_cap 票据读算术题答案；答案只存在服务端。 */
function readMathAnswer(ticket: string): string | undefined {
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

test("算术验证码：切换后可用且通过时不报 captcha 错误", async ({ page }) => {
  await page.goto("/login?mode=password");

  const response = page.waitForResponse((r) => r.url().includes("/api/captcha/math"), {
    timeout: 20_000,
  });
  await page.getByRole("button", { name: "换一种验证（算术题）" }).click();
  await response;

  const cookies = await page.context().cookies();
  const ticket = cookies.find((c) => c.name === "zh_cap")?.value ?? "";
  expect(ticket, "算术题出图后应下发 zh_cap 票据").not.toBe("");

  let answer = "";
  for (let i = 0; i < 20 && !answer; i++) {
    answer = readMathAnswer(ticket) ?? "";
    if (!answer) await page.waitForTimeout(100);
  }
  expect(answer, "应能从 e2e 库读到算术题答案").toMatch(/^[1-9]\d$/);

  const input = page.locator("#captcha");
  await expect(input).toHaveAttribute("inputmode", "numeric");
  await expect(input).toHaveAttribute("maxlength", "2");
  await input.fill(answer);

  await page.locator('input[name="email"]').fill(`math-${Date.now()}@example.com`);
  await page.locator('input[name="password"]').fill("definitely-wrong-password");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL(/error=|sent=1/);

  expect(page.url()).not.toMatch(/error=captcha/);
});
