import { safeExternalHref } from "./safe-url.ts";
import { isStorableImage } from "./post-images.ts";

export type ContactChannel = {
  kind: "email" | "group" | "groupLink";
  label: string;
  value: string;
  href?: string;
  external?: boolean;
};

// 收紧到可直接拼 mailto 的字符：? # % 等会生成带 BCC/片段的异常链接
const EMAIL_RE = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PLACEHOLDER_EMAIL_DOMAINS = ["example.com", "example.org", "example.net", "test.com"];
const PLACEHOLDER_EMAIL_LOCALS = ["you", "test", "example"];
const GROUP_NUMBER_RE = /^\d{5,12}$/;
const ASCENDING_GROUP_SEQUENCE = "123456789012";

const normalized = (value?: string): string => String(value ?? "").trim();

/** 只放行看起来能真实投递的地址，配置里的占位邮箱不能变成页面上的假客服。 */
export function isContactEmail(raw?: string): boolean {
  const value = normalized(raw);
  if (!EMAIL_RE.test(value) || value.length > 254) return false;

  const at = value.lastIndexOf("@");
  const local = value.slice(0, at).toLowerCase();
  const domain = value.slice(at + 1).toLowerCase();
  if (PLACEHOLDER_EMAIL_LOCALS.includes(local)) return false;
  return !PLACEHOLDER_EMAIL_DOMAINS.some(
    (placeholder) => domain === placeholder || domain.endsWith(`.${placeholder}`)
  );
}

/** QQ 群号必须是 5-12 位真实数字，连续递增和纯重复数字属于占位值。 */
export function isGroupNumber(raw?: string): boolean {
  const value = normalized(raw);
  if (!GROUP_NUMBER_RE.test(value)) return false;
  if (/^(\d)\1+$/.test(value)) return false;
  return value !== ASCENDING_GROUP_SEQUENCE.slice(0, value.length);
}

function safeGroupUrl(raw?: string): string | null {
  const value = normalized(raw);
  // safeExternalHref 也接受 http；群链接必须 https，避免明文入口被劫持。
  if (!/^https:\/\//i.test(value)) return null;
  return safeExternalHref(value);
}

export function isGroupUrl(raw?: string): boolean {
  return safeGroupUrl(raw) !== null;
}

// 群二维码只收静态图片后缀；svg/document 等即使 content-type 声明为图片也不展示。
// 后缀在 pathname 上校验，避免 ?q=x.png 这类把查询参数伪装成图片。
const QR_IMAGE_RE = /\.(?:png|jpe?g|webp|avif)$/i;

/**
 * 群二维码图片直链：必须 https、通过安全 URL 结构校验、带图片后缀，
 * 并且必须与 /api/img 代理的 isStorableImage 口径一致——否则页面放行了图片，
 * 代理却以 403 拒绝（gif / 非 443 端口 / logo 路径都会被代理侧拒），用户看到破图。
 * 页面再经 imgProxyUrl 签名代理加载，让 CSP img-src 'self' 不必放通任意图床。
 * 不配或非法时返回 null，页面不渲染图片。
 */
export function groupQrImageSrc(raw?: string): string | null {
  const value = normalized(raw);
  if (!value) return null;
  const safe = safeGroupUrl(value);
  if (!safe || !isStorableImage(safe)) return null;
  return QR_IMAGE_RE.test(new URL(safe).pathname) ? safe : null;
}

/** 配置驱动地生成可展示客服渠道；没配或值像占位符时不返回任何渠道。 */
export function contactChannels(input: {
  email?: string;
  groupNumber?: string;
  groupUrl?: string;
}): ContactChannel[] {
  const channels: ContactChannel[] = [];

  const email = normalized(input.email);
  if (isContactEmail(email)) {
    channels.push({ kind: "email", label: "邮箱", value: email, href: `mailto:${email}` });
  }

  const groupNumber = normalized(input.groupNumber);
  if (isGroupNumber(groupNumber)) {
    channels.push({ kind: "group", label: "QQ群号", value: groupNumber });
  }

  const groupUrl = safeGroupUrl(input.groupUrl);
  if (groupUrl) {
    channels.push({
      kind: "groupLink",
      label: "群链接",
      value: groupUrl,
      href: groupUrl,
      external: true,
    });
  }

  return channels;
}
