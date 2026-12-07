import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import {
  isOAuthProvider,
  resolveOAuthConfig,
  type OAuthProvider,
  type OAuthProviderConfig,
} from "@/lib/oauth-config";
import {
  decodeOAuthState,
  oauthStateSecret,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_COOKIE_PATH,
} from "@/lib/oauth-state";
import { normalizeOAuthUid, oauthDisplayName, oauthSyntheticEmail } from "@/lib/oauth-identity";
import {
  displayNameFromProfile,
  parseFormToken,
  parseJsonpObject,
  parseJsonToken,
} from "@/lib/oauth-profile";
import { createOAuthBinding, createUser, findOAuthBinding, findUserByEmail } from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { setUserCookie } from "@/lib/user-auth";

export const dynamic = "force-dynamic";

const FETCH_TIMEOUT_MS = 8_000;

type RemoteIdentity = { uid: string; nickname: string };

async function fetchText(url: string, init?: RequestInit): Promise<string> {
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`oauth_http_${res.status}`);
  return res.text();
}

async function exchangeCode(
  provider: OAuthProvider,
  config: OAuthProviderConfig,
  code: string
): Promise<RemoteIdentity> {
  const params = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
  });

  const tokenText =
    config.tokenMethod === "GET"
      ? await fetchText(`${config.tokenUrl}?${params.toString()}`)
      : await fetchText(config.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: params.toString(),
        });

  let accessToken: string;
  let uid: string;
  if (provider === "qq") {
    accessToken = parseFormToken(tokenText);
    if (!accessToken) throw new Error("qq_token_missing");
    const meText = await fetchText(
      `${config.identityUrl}?${new URLSearchParams({ access_token: accessToken, format: "json" })}`
    );
    const me = parseJsonpObject(meText);
    uid = typeof me?.openid === "string" ? me.openid.trim() : "";
  } else {
    const token = parseJsonToken(tokenText);
    if (!token) throw new Error("weibo_token_missing");
    accessToken = token.accessToken;
    uid = token.uid;
  }
  if (!normalizeOAuthUid(uid)) throw new Error("oauth_uid_invalid");

  const profileUrl = new URL(config.userInfoUrl);
  profileUrl.searchParams.set("access_token", accessToken);
  if (provider === "qq") {
    // QQ get_user_info 的官方参数是 oauth_consumer_key(APPID) + openid；
    // OAuth2 通用的 client_id / uid 会被忽略，昵称只能回落到默认值。
    profileUrl.searchParams.set("oauth_consumer_key", config.clientId);
    profileUrl.searchParams.set("openid", uid);
    profileUrl.searchParams.set("format", "json");
  } else {
    profileUrl.searchParams.set("uid", uid);
  }
  const profileText = await fetchText(profileUrl.toString());
  return { uid, nickname: displayNameFromProfile(provider, profileText) };
}

/** 微信/微博回调统一入口：state 一次性校验 → 换 token → 绑定或建号 → 复用 zh_user 会话 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return new NextResponse("Not Found", { status: 404 });
  const config = resolveOAuthConfig(provider);
  if (!config) return new NextResponse("Not Found", { status: 404 });
  // 反代下 Next 的请求 URL 可能是 0.0.0.0:3000，不能拿它拼公开跳转地址；
  // redirectUri 由 NEXT_PUBLIC_SITE_URL 生成，是本站对外的唯一可信来源。
  const siteOrigin = new URL(config.redirectUri).origin;

  const jar = await cookies();
  const rawState = jar.get(OAUTH_STATE_COOKIE)?.value ?? "";
  jar.delete({ name: OAUTH_STATE_COOKIE, path: OAUTH_STATE_COOKIE_PATH });
  const state = decodeOAuthState(rawState, oauthStateSecret());
  const next = state?.next ?? "/";
  const fail = (error: string) =>
    NextResponse.redirect(
      new URL(`/login?error=${error}&next=${encodeURIComponent(next)}`, siteOrigin)
    );

  if (
    !state ||
    state.provider !== provider ||
    !rawState ||
    (req.nextUrl.searchParams.get("state") ?? "") !== rawState
  ) {
    return fail("oauth_state");
  }
  if (req.nextUrl.searchParams.get("error")) return fail("oauth_denied");
  const code = (req.nextUrl.searchParams.get("code") ?? "").trim();
  if (!code) return fail("oauth_denied");

  const ip = await clientIp();
  const limited = rateLimit(`oauth-callback:${ip}`, 30, 60_000);
  if (!limited.ok) return fail("rate");

  try {
    const identity = await exchangeCode(provider, config, code);
    const uid = normalizeOAuthUid(identity.uid);
    if (!uid) return fail("oauth_failed");

    const email = oauthSyntheticEmail(provider, uid);
    let binding = await findOAuthBinding(provider, uid);
    let userId = binding?.user_id;
    if (!userId) {
      await createUser(email, oauthDisplayName(provider, identity.nickname));
      const user = await findUserByEmail(email);
      if (!user) return fail("oauth_failed");
      userId = user.id;
      // 并发回调只有一个请求能写入；失败方重查已存在的绑定，避免建出重复账号
      if (!(await createOAuthBinding(userId, provider, uid))) {
        binding = await findOAuthBinding(provider, uid);
        userId = binding?.user_id ?? userId;
      }
    }

    await setUserCookie(userId);
    return NextResponse.redirect(new URL(next, siteOrigin));
  } catch (err) {
    // 不记录 code / token / secret，只记平台与错误类别
    console.error(
      "[oauth] callback failed",
      provider,
      err instanceof Error ? err.message : "unknown"
    );
    return fail("oauth_failed");
  }
}
