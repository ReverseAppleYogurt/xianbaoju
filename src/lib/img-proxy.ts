import crypto from "node:crypto";

/**
 * 同源图片代理的签名工具。
 *
 * 详情页用原生 <img> 加载任意公网 https 图床；如果 CSP 直接放通 https:，
 * 一旦出现 HTML 注入就有 <img> 外带通道。改成全部走 /api/img 后，
 * 浏览器只请求本站，代理侧再做 SSRF / 内容类型 / 体积校验。
 * 签名防止该端点被当成任意 URL 的开放代理。
 */
function secret(): string {
  const configured = process.env.IMG_PROXY_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;
  // 生产必须有 ADMIN_SECRET（auth.ts 已有启动告警）；开发环境给固定值便于本地/E2E
  return process.env.NODE_ENV === "production" ? "" : "dev-img-proxy-secret";
}

export function imgProxySecretConfigured(): boolean {
  return Boolean(secret());
}

export function signImageUrl(raw: string): string {
  return crypto.createHmac("sha256", secret()).update(`img:${raw}`).digest("hex").slice(0, 32);
}

export function verifyImageSig(raw: string, sig: string): boolean {
  const a = Buffer.from(signImageUrl(raw));
  const b = Buffer.from(String(sig ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 生产缺签名密钥时保留原外链（CSP 会拦截），不让页面渲染直接抛错 */
export function imgProxyUrl(raw: string): string {
  if (!imgProxySecretConfigured()) return raw;
  return `/api/img?u=${encodeURIComponent(raw)}&s=${signImageUrl(raw)}`;
}
