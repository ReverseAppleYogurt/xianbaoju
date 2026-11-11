import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { CAPTCHA_COOKIE, CAPTCHA_TTL_MS, buildCaptchaSvg, randomCaptchaCode } from "@/lib/captcha";
import { insertCaptcha } from "@/lib/queries";
import { checkCaptchaLimit } from "@/lib/login-limits";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 图形验证码出图接口。
 *
 * 为什么是「出图 + cookie 票据」而不是在 URL 或 SVG 里带上答案：
 * - 答案进 URL 会进浏览器历史、Referer、反代访问日志；
 * - 答案进 SVG 等于把答案直接给到客户端，脚本一读就过。
 *
 * 响应必须 no-store：验证码图片被缓存住，用户看到的永远是上一张，等于永远失败。
 */
export async function GET() {
  const ip = await clientIp();
  if (!checkCaptchaLimit(ip)) {
    return new NextResponse("too many requests", {
      status: 429,
      headers: { "Cache-Control": "no-store", "Retry-After": "60" },
    });
  }

  const code = randomCaptchaCode();
  const id = randomBytes(16).toString("base64url");
  await insertCaptcha(id, code);

  const res = new NextResponse(buildCaptchaSvg(code), {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
  res.cookies.set(CAPTCHA_COOKIE, id, {
    httpOnly: true,
    sameSite: "lax",
    // 未上 HTTPS 的本地/内网部署不能带 Secure，否则浏览器直接不存 cookie，永远校验失败
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.floor(CAPTCHA_TTL_MS / 1000),
  });
  return res;
}
