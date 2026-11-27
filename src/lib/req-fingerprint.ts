/**
 * 请求指纹的粗粒度归一化（纯函数，供人机验证票据与失败退避共用）。
 *
 * 只保留 /24（IPv4）或 /48（IPv6）前缀与 UA 大类：
 * - 不落完整 IP / UA，库的隐私口径不变；
 * - 移动网络切换仍在同一 /24 内时不会误伤，跨段才重新挑战。
 */
/**
 * IPv6 展开成 8 个 hextet 后取前 3 段组成 /48 前缀。
 * 直接 split(":") 无法处理 `::` 压缩与大小写，同一客户端的不同写法会被拆成不同指纹，
 * 导致票据跨表示失效、限流/退避桶被拆分。
 */
function ipv6Prefix48(raw: string): string | null {
  const value = raw.split("%")[0].toLowerCase(); // 去掉 zone id（%eth0）
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  // IPv4-mapped（::ffff:192.0.2.1）末尾是点分，先展开成两个 hextet 再计缺失段，
  // 否则会把它当 1 段导致 groups 变成 9 段、落到兜底 "ipv6"。
  if (tail.length && tail[tail.length - 1].includes(".")) {
    const v4 = tail.pop()!.split(".").map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    tail.push(
      ((v4[0] << 8) | v4[1]).toString(16).padStart(4, "0"),
      ((v4[2] << 8) | v4[3]).toString(16).padStart(4, "0")
    );
  }
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length >= 8) return null;
  const missing = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups: string[] = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  // 去前导零（db8 而非 0db8），保证展开/压缩写法归一到同一字符串前缀
  return `${groups
    .slice(0, 3)
    .map((g) => g.replace(/^0+(?!$)/, ""))
    .join(":")}::/48`;
}

export function ipPrefix(ip: string): string {
  const raw = String(ip ?? "").trim();
  if (!raw || raw === "local" || raw === "unknown") return "local";
  if (raw.includes(":")) return ipv6Prefix48(raw) ?? "ipv6";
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
