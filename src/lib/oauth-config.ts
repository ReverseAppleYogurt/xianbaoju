/**
 * QQ / 微博 OAuth 登录的服务端配置。
 *
 * 凭证只从服务端 env 读取，绝不进入 NEXT_PUBLIC_*；未配置或缺少 SITE_URL 时
 * resolveOAuthConfig 返回 null，登录页据此不渲染第三方入口，回调也直接 404。
 */

export type OAuthProvider = "qq" | "weibo";

export type OAuthProviderConfig = {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  tokenMethod: "GET" | "POST";
  tokenIsJson: boolean;
  /** QQ 用 /me 取 openid；微博的 token 响应已含 uid，留空 */
  identityUrl: string;
  userInfoUrl: string;
  scope: string;
  redirectUri: string;
};

const ENDPOINTS: Record<
  OAuthProvider,
  Omit<OAuthProviderConfig, "clientId" | "clientSecret" | "redirectUri">
> = {
  qq: {
    authorizeUrl: "https://graph.qq.com/oauth2.0/authorize",
    tokenUrl: "https://graph.qq.com/oauth2.0/token",
    tokenMethod: "GET",
    tokenIsJson: false,
    identityUrl: "https://graph.qq.com/oauth2.0/me",
    userInfoUrl: "https://graph.qq.com/user/get_user_info",
    scope: "get_user_info",
  },
  weibo: {
    authorizeUrl: "https://api.weibo.com/oauth2/authorize",
    tokenUrl: "https://api.weibo.com/oauth2/access_token",
    tokenMethod: "POST",
    tokenIsJson: true,
    identityUrl: "",
    userInfoUrl: "https://api.weibo.com/2/users/show.json",
    scope: "",
  },
};

const read = (value?: string) => (value ?? "").trim();

export function isOAuthProvider(value: string): value is OAuthProvider {
  return value === "qq" || value === "weibo";
}

/** 站点根地址必须显式配置，避免回调域名在 dev / 生产之间漂移 */
export function resolveSiteRoot(raw?: string): string {
  const value = read(raw).replace(/\/+$/, "");
  return /^https?:\/\/[^\s/]+$/i.test(value) ? value : "";
}

export function resolveOAuthConfig(
  provider: OAuthProvider,
  env: Record<string, string | undefined> = process.env,
  siteUrlRaw?: string
): OAuthProviderConfig | null {
  const root = resolveSiteRoot(siteUrlRaw ?? env.NEXT_PUBLIC_SITE_URL);
  if (!root) return null;

  const keys: Record<OAuthProvider, [string, string]> = {
    qq: ["QQ_APPID", "QQ_APPKEY"],
    weibo: ["WEIBO_APPKEY", "WEIBO_APPSECRET"],
  };
  const [idKey, secretKey] = keys[provider];
  const clientId = read(env[idKey]);
  const clientSecret = read(env[secretKey]);
  if (!clientId || !clientSecret) return null;

  return {
    ...ENDPOINTS[provider],
    clientId,
    clientSecret,
    redirectUri: `${root}/api/auth/${provider}/callback`,
  };
}

export function isOAuthEnabled(
  provider: OAuthProvider,
  env: Record<string, string | undefined> = process.env,
  siteUrlRaw?: string
): boolean {
  return resolveOAuthConfig(provider, env, siteUrlRaw) !== null;
}
