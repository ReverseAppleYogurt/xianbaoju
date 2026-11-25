import type { NextRequest } from "next/server";
import { resolveCookieSecure } from "./cookie-secure.ts";

/**
 * 两种验证码票据 Cookie 的 Secure 共用判定。
 *
 * 与用户会话口径一致：XFP 首段优先；缺头时回退 NODE_ENV。
 * 不允许图形码/算术码各写一套 OR 逻辑，否则同一请求下两种票据策略会分裂。
 */
export function resolveCaptchaCookieSecure(req: NextRequest): boolean {
  return resolveCookieSecure(req.headers.get("x-forwarded-proto"), process.env.NODE_ENV);
}
