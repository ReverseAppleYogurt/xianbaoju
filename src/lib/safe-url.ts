/**
 * 后台配置类外链（广告位 / 活动 / 采集源）的统一入口校验。
 *
 * 与 allowlist.ts 的 isAllowedUrl 不同：转链白名单只放 20 个平台域，
 * 而推广位本来就允许跳任意合作域名，这里只卡「协议与 URL 结构」，不卡域名。
 * React 会自动转义属性值，但不会拦截 javascript: / data: 这类 scheme。
 */
const MAX_LEN = 2048;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HOST_RE = /^[a-z0-9.-]+$/;

/** 返回规范化后的绝对 http(s) URL；任何可疑 scheme / 结构都返回 null */
export function safeExternalHref(raw: string): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value.length > MAX_LEN || CONTROL_RE.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // userinfo 既能混淆目标域名，也不该出现在推广链接里
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.startsWith(".") || host.endsWith(".")) return null;
  if (!HOST_RE.test(host)) return null;
  // 推广位不该指向 IP 字面量（含 new URL 归一化后的十进制写法）
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  return url.href;
}

export function isSafeExternalHref(raw: string): boolean {
  return safeExternalHref(raw) !== null;
}

/**
 * 数据驱动的 CSS 颜色（频道色 / 活动色）兜底。
 * style-src 目前允许内联样式，若颜色值里夹带 `;` / url() 就能注入额外声明或发起外链请求。
 * React 通过 CSSOM 设置单个属性，不是字符串拼 HTML，这个兜底是纵深防御。
 */
/**
 * CSS 颜色用「可疑字符黑名单」而不是语法白名单：现代颜色语法（空格分隔 rgb、
 * hsl(210deg ...)、color-mix()、var(--x, red)）太多，白名单会把合法值一律替换成默认蓝。
 * 只要不含可结束声明 / 发起外链 / 闭合标签的字符，就交给浏览器 CSS 解析器处理。
 */
const UNSAFE_COLOR_RE = /[;{}<>]|url\s*\(|expression\s*\(|\/\*|\/\/|\\|[\u0000-\u001f\u007f]/i;

export function isSafeColor(raw: string): boolean {
  const value = String(raw ?? "").trim();
  return value.length > 0 && value.length <= 128 && !UNSAFE_COLOR_RE.test(value);
}

export function safeColor(raw: string, fallback = "#1677ff"): string {
  const value = String(raw ?? "").trim();
  return isSafeColor(value) ? value : fallback;
}

/** 频道 slug 只允许小写字母 / 数字 / 连字符，避免污染 URL 与 XML 输出 */
export function isSafeSlug(raw: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(raw ?? "").trim());
}
