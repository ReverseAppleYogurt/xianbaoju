import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  CAPTCHA_COOKIE,
  CAPTCHA_TTL_MS,
  buildCaptchaSvg,
  encodeCaptchaTicket,
  randomCaptchaCode,
} from "@/lib/captcha";
import { resolveCaptchaCookieSecure } from "@/lib/captcha-http";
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
  // 与算术码、用户会话同口径：XFP 首段优先，缺头回退 NODE_ENV。
  // 纯 HTTP 生产部署带 Secure 会让浏览器直接丢弃票据 cookie，登录/发码 100% 失败。
  const isHttps = resolveCaptchaCookieSecure(req);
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
  // 票据带类型前缀（g.<id>）：服务端按票据类型选校验规则，表单 captcha-kind 不作数
  res.cookies.set(CAPTCHA_COOKIE, encodeCaptchaTicket(id, "graphic"), {
    httpOnly: true,
    sameSite: "lax",
    // 只有本次请求确实走 https 才带 Secure；纯 HTTP 部署必须能存下票据 cookie
    secure: isHttps,
    path: "/",
    maxAge: Math.floor(CAPTCHA_TTL_MS / 1000),
  });
  return res;
}
