import crypto from "node:crypto";

/**
 * 同源图片代理的签名工具。
 *
 * 详情页用原生 <img> 加载任意公网 https 图床；如果 CSP 直接放通 https:，
 * 一旦出现 HTML 注入就有 <img> 外带通道。改成全部走 /api/img 后，
 * 浏览器只请求本站，代理侧再做 SSRF / 内容类型 / 体积校验。
 * 签名防止该端点被当成任意 URL 的开放代理。
 */
const g = globalThis as unknown as { __zhxbImgProxySecret?: string };

function secret(): string {
  const configured = process.env.IMG_PROXY_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;

  // 不能因为漏配密钥就退回「外链图片」：CSP 已收紧到 'self'，那样会 100% 破图。
  // 单实例部署用进程内随机密钥保证可用；多实例必须显式配置同一 IMG_PROXY_SECRET。
  if (!g.__zhxbImgProxySecret) {
    g.__zhxbImgProxySecret = crypto.randomBytes(32).toString("base64url");
    console.error(
      "[安全] 未设置 IMG_PROXY_SECRET / ADMIN_SECRET：图片代理使用进程内临时密钥；" +
        "单实例可用，多实例必须配置同一密钥，重启后旧签名失效"
    );
  }
  return g.__zhxbImgProxySecret;
}

export function signImageUrl(raw: string): string {
  return crypto.createHmac("sha256", secret()).update(`img:${raw}`).digest("hex").slice(0, 32);
}

export function verifyImageSig(raw: string, sig: string): boolean {
  const a = Buffer.from(signImageUrl(raw));
  const b = Buffer.from(String(sig ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function imgProxyUrl(raw: string): string {
  return `/api/img?u=${encodeURIComponent(raw)}&s=${signImageUrl(raw)}`;
}

/**
 * 部分图床按 Referer 防盗链：豆瓣无 Referer 返回 418 + 14 字节占位图，
 * 带第三方站点 Referer 直接 403。代理侧按 host 补一个被认可的 Referer，
 * 未知图床保持不发送，避免反而触发 403。
 */
export function upstreamImageReferer(hostname: string): string | null {
  const host = String(hostname ?? "").toLowerCase();
  if (host === "doubanio.com" || host.endsWith(".doubanio.com")) return "https://www.douban.com/";
  if (host === "sinaimg.cn" || host.endsWith(".sinaimg.cn")) return "https://weibo.com/";
  return null;
}
