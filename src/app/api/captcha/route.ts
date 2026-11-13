import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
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
export async function GET(req: NextRequest) {
  // 与 src/proxy.ts 同口径：按本次请求的实际协议决定是否下发 Secure。
  // 纯 HTTP 生产部署带 Secure 会让浏览器直接丢弃票据 cookie，登录/发码 100% 失败。
  const forwardedProto = (req.headers.get("x-forwarded-proto") ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isHttps = forwardedProto === "https" || req.nextUrl.protocol === "https:";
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
    // 只有本次请求确实走 https 才带 Secure；纯 HTTP 部署必须能存下票据 cookie
    secure: isHttps,
    path: "/",
    maxAge: Math.floor(CAPTCHA_TTL_MS / 1000),
  });
  return res;
}
