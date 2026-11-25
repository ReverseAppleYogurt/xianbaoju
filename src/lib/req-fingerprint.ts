/**
 * 请求指纹的粗粒度归一化（纯函数，供人机验证票据与失败退避共用）。
 *
 * 只保留 /24（IPv4）或 /48（IPv6）前缀与 UA 大类：
 * - 不落完整 IP / UA，库的隐私口径不变；
 * - 移动网络切换仍在同一 /24 内时不会误伤，跨段才重新挑战。
 */
export function ipPrefix(ip: string): string {
  const raw = String(ip ?? "").trim();
  if (!raw || raw === "local" || raw === "unknown") return "local";
  if (raw.includes(":")) {
    const parts = raw.split(":", 3);
    return parts.length === 3 ? `${parts.join(":")}::/48` : "ipv6";
  }
  const parts = raw.split(".");
  return parts.length === 4 ? `${parts.slice(0, 3).join(".")}.0/24` : "ipv4";
}

export type UaClass = "bot" | "mobile" | "desktop";

export function uaClass(ua: string): UaClass {
  const raw = String(ua ?? "").toLowerCase();
  if (!raw) return "desktop";
  if (/(bot|crawler|spider|slurp|headless)/.test(raw)) return "bot";
  if (/(mobile|iphone|ipod|android.*mobile|windows phone)/.test(raw)) return "mobile";
  return "desktop";
}
