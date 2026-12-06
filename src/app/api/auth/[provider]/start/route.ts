import { NextRequest, NextResponse } from "next/server";
import { resolveCookieSecure } from "@/lib/cookie-secure";
import { isOAuthProvider, resolveOAuthConfig } from "@/lib/oauth-config";
import {
  encodeOAuthState,
  newOAuthNonce,
  oauthStateSecret,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_COOKIE_PATH,
  OAUTH_STATE_TTL_MS,
} from "@/lib/oauth-state";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { safeNext } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

/** 发起第三方登录：凭证或 SITE_URL 未配置时直接 404，不在页面上暴露半成品入口 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return new NextResponse("Not Found", { status: 404 });
  const config = resolveOAuthConfig(provider);
  if (!config) return new NextResponse("Not Found", { status: 404 });

  const ip = await clientIp();
  const limited = rateLimit(`oauth-start:${ip}`, 30, 60_000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
    );
  }

  const next = safeNext(req.nextUrl.searchParams.get("next"));
  const state = encodeOAuthState(
    {
      provider,
      next,
      expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
      nonce: newOAuthNonce(),
    },
    oauthStateSecret()
  );

  const authorize = new URL(config.authorizeUrl);
  authorize.searchParams.set("client_id", config.clientId);
  authorize.searchParams.set("redirect_uri", config.redirectUri);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("state", state);
  if (config.scope) authorize.searchParams.set("scope", config.scope);

  const res = NextResponse.redirect(authorize);
  res.cookies.set(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: resolveCookieSecure(req.headers.get("x-forwarded-proto"), process.env.NODE_ENV),
    sameSite: "lax",
    path: OAUTH_STATE_COOKIE_PATH,
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
  });
  return res;
}
