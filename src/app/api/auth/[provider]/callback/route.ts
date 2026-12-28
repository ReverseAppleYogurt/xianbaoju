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
import {
  normalizeOAuthUid,
  oauthDisplayName,
  oauthNameCandidate,
  oauthNameTagged,
  oauthSyntheticEmail,
} from "@/lib/oauth-identity";
import {
  displayNameFromProfile,
  parseFormToken,
  parseJsonpObject,
  parseJsonToken,
  profileErrorCode,
} from "@/lib/oauth-profile";
import {
  createOAuthBinding,
  createUser,
  deleteOAuthBinding,
  findOAuthBinding,
  findUserByEmail,
  getUser,
  updateUserNickname,
} from "@/lib/queries";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";
import { recordLoginStat } from "@/lib/stat";
import { setUserCookie } from "@/lib/user-auth";

export const dynamic = "force-dynamic";

const FETCH_TIMEOUT_MS = 8_000;

/** profileIssue 只用于日志分类，不含平台返回正文 */
type RemoteIdentity = { uid: string; nickname: string; profileIssue: string };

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

  // 资料接口只是取昵称：平台未审核应用会整块拒绝（微博 21321/403），
  // 不能因为它失败就把已经拿到的 uid 一起丢掉、让用户登不进来。
  let nickname = "";
  let profileIssue = "";
  try {
    const profileText = await fetchText(profileUrl.toString());
    nickname = displayNameFromProfile(provider, profileText);
    if (!nickname) profileIssue = profileErrorCode(profileText) || "name_empty";
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    profileIssue = /^oauth_http_\d+$/.test(message) ? message : "profile_failed";
  }
  return { uid, nickname, profileIssue };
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
    if (identity.profileIssue) {
      // 只记分类，不记返回正文 / token / uid
      console.error("[oauth] profile name unavailable", provider, identity.profileIssue);
    }

    const email = oauthSyntheticEmail(provider, uid);
    const nameCandidate = oauthNameCandidate(identity.nickname);
    if (nameCandidate && oauthNameTagged(provider, identity.nickname)) {
      // 昵称命中站内保留字，已追加平台标记；只记分类，不回显昵称本身
      console.error("[oauth] profile name tagged", provider);
    }
    let binding = await findOAuthBinding(provider, uid);
    let userId = binding?.user_id;
    let boundUser = userId ? await getUser(userId) : undefined;
    // 残留绑定可能指向已删用户：setUserCookie 会静默不写 cookie，回调仍 307 到 next。
    // 只删这条陈旧绑定，再走下方新建用户 + 新建绑定的自愈路径。
    if (binding && !boundUser) {
      await deleteOAuthBinding(provider, uid, binding.user_id);
      binding = undefined;
      userId = undefined;
      boundUser = undefined;
    }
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
    } else if (nameCandidate && boundUser) {
      // 平台侧改过名就同步过来（含保留字追加的平台标记）；中性回落名不覆盖已有昵称
      const display = oauthDisplayName(provider, identity.nickname);
      if (boundUser.nickname !== display) {
        await updateUserNickname(boundUser.id, display);
      }
    }

    // 兜底：并发重建/重查绑定时可能指向不存在的用户，不签发无效会话也不记登录统计
    if (!(await getUser(userId))) return fail("oauth_failed");

    await setUserCookie(userId);
    // OAuth 登录成功同样计入「登录时段分布」；只记去标识化维度，不记邮箱/user id。
    recordLoginStat({
      ip,
      ua: req.headers.get("user-agent") ?? "",
      hints: {
        model: req.headers.get("sec-ch-ua-model"),
        platform: req.headers.get("sec-ch-ua-platform"),
        platformVersion: req.headers.get("sec-ch-ua-platform-version"),
      },
    });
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
