/**
 * 统计维度的纯函数：设备分类、粗略地域、脱敏 IP 标签。
 *
 * 为什么单独成文件：
 * - proxy 跑在 Edge runtime，不能引 node:net / geoip 数据库；这里只用字符串与正则。
 * - 可像 stat-collect.ts 一样被 node:test 直接断言，不依赖数据库与 Next。
 *
 * 隐私基线（沿用 schema.ts 对 stat_events 的约定）：绝不落完整 IP / UA 原文。
 * 本模块产出的三个值都是「去向粗分」：device 是设备大类；region 是国内大区/境外/未知；
 * ipLabel 是 IPv4 前三段 + .* / IPv6 前两组 + :: 的脱敏标签，仅用于后台在线 TOP10 展示，
 * 即使数据泄露也无法还原到单台主机。
 */

export type DeviceClass = "mobile" | "tablet" | "desktop" | "other";

const TABLET_RE = /(?:ipad|tablet|playbook|kindle|silk|nexus\s*7|sm-t|tab\s*\d)/i;
const MOBILE_RE =
  /(?:iphone|ipod|android|windows\s*phone|blackberry|mobile|phone|webos|symbian|htc|oppo|vivo|huawei|xiaomi|redmi|oneplus)/i;
const DESKTOP_RE = /(?:windows|macintosh|mac\s+os\s*x|cros|linux|x11|freebsd)/i;

/** UA → 设备大类。顺序：平板优先于手机（iPadOS 的 UA 含 Mobile 字样），其余按兜底归类。 */
export function classifyDevice(ua: string | null | undefined): DeviceClass {
  const value = (ua ?? "").slice(0, 512);
  if (!value.trim()) return "other";
  if (TABLET_RE.test(value)) return "tablet";
  if (MOBILE_RE.test(value)) return "mobile";
  if (DESKTOP_RE.test(value)) return "desktop";
  return "other";
}

export const DEVICE_LABELS: Record<DeviceClass, string> = {
  mobile: "手机",
  tablet: "平板",
  desktop: "桌面",
  other: "其他/未知",
};

export type RegionClass =
  | "huabei"
  | "huadong"
  | "huanan"
  | "huazhong"
  | "xinan"
  | "xibei"
  | "dongbei"
  | "hkmo"
  | "overseas"
  | "local"
  | "unknown";

export const REGION_LABELS: Record<RegionClass, string> = {
  huabei: "华北",
  huadong: "华东",
  huanan: "华南",
  huazhong: "华中",
  xinan: "西南",
  xibei: "西北",
  dongbei: "东北",
  hkmo: "港澳台",
  overseas: "境外",
  local: "本地/内网",
  unknown: "未知",
};

/**
 * 中国大陆省级 IP 段的「大区粗分」表。只收录主流运营商常见的 /8 或 /12 段，
 * 目的是给后台一个可读的地域分布，不追求地理精度；未命中一律 unknown。
 * 数据刻意保持小、可审计；引入 GeoIP 库要额外依赖与定期更新，不适合本项目。
 */
const CN_PREFIXES: Array<{ prefix: string; region: RegionClass }> = [
  // 华北：北京 / 天津 / 河北 / 山西 / 内蒙古
  { prefix: "1.24", region: "huabei" },
  { prefix: "61.135", region: "huabei" },
  { prefix: "111.206", region: "huabei" },
  { prefix: "124.65", region: "huabei" },
  { prefix: "202.99", region: "huabei" },
  { prefix: "218.26", region: "huabei" },
  { prefix: "221.208", region: "huabei" },
  // 华东：上海 / 江苏 / 浙江 / 安徽 / 福建 / 江西 / 山东
  { prefix: "61.152", region: "huadong" },
  { prefix: "116.226", region: "huadong" },
  { prefix: "222.64", region: "huadong" },
  { prefix: "49.77", region: "huadong" },
  { prefix: "58.240", region: "huadong" },
  { prefix: "60.190", region: "huadong" },
  { prefix: "218.75", region: "huadong" },
  { prefix: "112.80", region: "huadong" },
  { prefix: "27.115", region: "huadong" },
  // 华南：广东 / 广西 / 海南
  { prefix: "61.144", region: "huanan" },
  { prefix: "113.64", region: "huanan" },
  { prefix: "120.232", region: "huanan" },
  { prefix: "58.60", region: "huanan" },
  { prefix: "112.96", region: "huanan" },
  { prefix: "59.40", region: "huanan" },
  // 华中：河南 / 湖北 / 湖南
  { prefix: "61.136", region: "huazhong" },
  { prefix: "119.97", region: "huazhong" },
  { prefix: "171.8", region: "huazhong" },
  { prefix: "58.246", region: "huazhong" },
  { prefix: "218.80", region: "huazhong" },
  // 西南：四川 / 重庆 / 云南 / 贵州 / 西藏
  { prefix: "61.139", region: "xinan" },
  { prefix: "171.213", region: "xinan" },
  { prefix: "116.55", region: "xinan" },
  { prefix: "182.140", region: "xinan" },
  // 西北：陕西 / 甘肃 / 青海 / 宁夏 / 新疆
  { prefix: "61.134", region: "xibei" },
  { prefix: "117.36", region: "xibei" },
  { prefix: "124.70", region: "xibei" },
  // 东北：辽宁 / 吉林 / 黑龙江
  { prefix: "218.24", region: "dongbei" },
  { prefix: "123.234", region: "dongbei" },
  { prefix: "60.10", region: "dongbei" },
  // 港澳台
  { prefix: "113.208", region: "hkmo" },
  { prefix: "61.219", region: "hkmo" },
  { prefix: "210.65", region: "hkmo" },
];

/** 私有 / 回环 / 链路本地 / 未初始化地址，一律算「本地/内网」 */
function isLocalIp(ip: string): boolean {
  if (ip === "local") return true;
  if (ip === "unknown" || ip === "") return false;
  if (ip.includes(":")) {
    const lower = ip.toLowerCase();
    return (
      lower.startsWith("fe80") ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd")
    );
  }
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255))
    return false;
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 0
  );
}

/**
 * IP → 地域大类。只认内置前缀表，未知返回 unknown（不猜、不把境外误标成大陆）。
 * `local` 是 clientIpFromHeaders 在 TRUST_PROXY 未配时的固定返回值。
 */
export function classifyRegion(ip: string | null | undefined): RegionClass {
  const value = (ip ?? "").trim();
  if (isLocalIp(value)) return "local";
  if (value.includes(":")) return "unknown"; // IPv6 公网段不在内置表中
  for (const { prefix, region } of CN_PREFIXES) {
    if (value === prefix || value.startsWith(`${prefix}.`)) return region;
  }
  return "unknown";
}

/**
 * IP → 脱敏标签：IPv4 保留前三段（/24 前缀），IPv6 保留前两组（/32 前缀）。
 * 只用于后台「在线 IP TOP10」展示；无有效 IP 时返回空串，由调用方跳过。
 */
export function maskIpLabel(ip: string | null | undefined): string {
  const value = (ip ?? "").trim();
  if (!value || value === "local" || value === "unknown") return "";
  if (value.includes(":")) {
    const groups = value
      .replace(/^\[|\]$/g, "")
      .split("%")[0]
      .split(":");
    const head = groups.filter(Boolean).slice(0, 2).join(":");
    return head ? `${head}::` : "";
  }
  const parts = value.split(".");
  if (parts.length !== 4) return "";
  if (parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return "";
  return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
}
