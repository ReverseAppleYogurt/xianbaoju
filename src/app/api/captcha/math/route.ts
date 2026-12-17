import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  CAPTCHA_COOKIE,
  CAPTCHA_TTL_MINUTES,
  CAPTCHA_TTL_MS,
  encodeCaptchaTicket,
} from "@/lib/captcha";
import { resolveCaptchaCookieSecure } from "@/lib/captcha-http";
import { buildMathCaptchaSvg, generateMathCaptcha } from "@/lib/math-captcha";
import { checkCaptchaLimit } from "@/lib/login-limits";
import { insertCaptcha } from "@/lib/queries";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 算术题验证码（U2 C4）：只返回题目，答案只写 captchas.code。
 * 与 /api/captcha 共用 zh_cap 票据、TTL 与限流桶；query 仅用于绕缓存，绝不读取。
 */
export async function GET(req: NextRequest) {
  const ip = await clientIp();
  if (!checkCaptchaLimit(ip)) {
    return new NextResponse("too many requests", {
      status: 429,
      headers: { "Cache-Control": "no-store", "Retry-After": "60" },
    });
  }

  const { prompt, answer } = generateMathCaptcha();
  const id = randomBytes(16).toString("base64url");
  await insertCaptcha(id, answer, CAPTCHA_TTL_MINUTES);

  const res = new NextResponse(buildMathCaptchaSvg(prompt), {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
  // 票据带类型前缀（m.<id>）：服务端按票据类型选算术规则，不接受表单切换类型
  res.cookies.set(CAPTCHA_COOKIE, encodeCaptchaTicket(id, "math"), {
    httpOnly: true,
    sameSite: "lax",
    secure: resolveCaptchaCookieSecure(req),
    path: "/",
    maxAge: Math.floor(CAPTCHA_TTL_MS / 1000),
  });
  return res;
}
