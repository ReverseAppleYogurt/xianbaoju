/**
 * 站点根地址解析（Host 头白名单）。
 *
 * 邮件里的确认 / 退订链接必须指向本站可信域名；Host 头由客户端控制，
 * 直接信任任意 Host 会把带 token 的链接交给攻击者指定的域名。
 * 规则：
 * - Host 必须满足字符集校验（防止 CRLF / 路径 / userinfo 等注入）；
 * - hostname（小写、忽略端口）必须属于：配置站点 URL 的 hostname、
 *   固定域名 xianbaoju.com / www.xianbaoju.com、或开发环境的 localhost / 127.0.0.1 / ::1；
 * - 生产（以及未显式声明 development）不放行任意 Host，一律回退配置地址。
 */

export type SiteOriginInput = {
  host?: string | null;
  forwardedProto?: string | null;
  siteUrl?: string | null;
  publicSiteUrl?: string | null;
  nodeEnv?: string | null;
};

/** 固定放行的本站域名（备案前后两个主机名都可达） */
const FIXED_SITE_HOSTNAMES = new Set(["xianbaoju.com", "www.xianbaoju.com"]);

/** 仅开发环境放行的本机主机名 */
const DEV_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

const HOST_CHARSET_RE = /^[A-Za-z0-9.:-]+$/;
const FALLBACK_ORIGIN = "http://localhost:3000";

/** 从配置 URL 取 hostname（小写）；空值或非法 URL 返回 null */
function configuredHostname(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname || null;
  } catch {
    return null;
  }
}

/** 解析 Host 头的 hostname（小写，忽略端口）；字符集或格式不合法返回 null */
export function hostHeaderHostname(host: string | null | undefined): string | null {
  const value = (host ?? "").trim();
  if (!value || !HOST_CHARSET_RE.test(value)) return null;
  // 现有字符集不含方括号，裸 ::1 无法交给 URL 解析，单独识别
  if (value === "::1") return "::1";
  try {
    const hostname = new URL(`http://${value}`).hostname.toLowerCase();
    return hostname || null;
  } catch {
    return null;
  }
}

/** 该 Host 是否属于可信站点主机（比对用 hostname 小写） */
export function isAllowedSiteHost(
  host: string | null | undefined,
  opts: { siteUrl?: string | null; publicSiteUrl?: string | null; nodeEnv?: string | null } = {}
): boolean {
  const hostname = hostHeaderHostname(host);
  if (!hostname) return false;
  if (FIXED_SITE_HOSTNAMES.has(hostname)) return true;
  if (hostname === configuredHostname(opts.siteUrl)) return true;
  if (hostname === configuredHostname(opts.publicSiteUrl)) return true;
  // 仅显式 development 才放行本机；未设置 / test / production 一律按生产处理（fail-closed）
  if (opts.nodeEnv === "development" && DEV_HOSTNAMES.has(hostname)) return true;
  return false;
}

/**
 * 解析站点根地址：可信 Host 优先（保留按 x-forwarded-proto 选 http/https，
 * 线上只有 80，合法域名访问不能强制成 https），否则回退配置：
 * SITE_URL || NEXT_PUBLIC_SITE_URL || http://localhost:3000（去尾斜杠）。
 */
export function resolveSiteOrigin(input: SiteOriginInput = {}): string {
  const host = (input.host ?? "").trim();
  if (host && isAllowedSiteHost(host, input)) {
    const proto = (input.forwardedProto ?? "").trim() === "https" ? "https" : "http";
    return `${proto}://${host}`;
  }
  const configured = (input.siteUrl ?? "").trim() || (input.publicSiteUrl ?? "").trim();
  return (configured || FALLBACK_ORIGIN).replace(/\/+$/, "");
}
