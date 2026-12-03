/**
 * 统计维度的纯函数：设备分类、大区兜底、脱敏 IP 标签。
 *
 * 为什么单独成文件：只用字符串与正则，可被 node:test 直接断言，不依赖数据库与 Next。
 * 精确省市由 geoip.ts（Node-only）另行提供；本模块的大区值既是无 xdb 时的兜底，
 * 也是历史数据（迁移前写入的记录）的展示口径。
 *
 * 隐私基线（沿用 schema.ts 对 stat_events 的约定）：绝不落完整 IP / UA 原文。
 * device 是设备大类；classifyRegion 产出国内大区/境外/未知；lookupProvinceCity 产出「省|市」文本；
 * ipLabel 是 IPv4 前三段 + .* / IPv6 前两组 + :: 的脱敏标签。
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

export type DeviceDetail = { model: string; os: string; browser: string };

/**
 * UA → 设备明细（型号 / 系统版本 / 浏览器主版本）。自写正则、零新依赖：
 * 项目明确反对新增运行时依赖（ua-parser-js 有供应链前科），且真实需求只有
 * 「壳浏览器品牌+主版本 / OS 名+大版本 / 型号截断」三件事。
 *
 * 隐私基线：完整 UA 绝不落库。本函数产出的三个文本全部是粗粒度——
 * 浏览器只留主版本（Chrome 120 而非 120.0.0.0）、OS 只到大版本、型号截断到 32 字符。
 * 已知天然限制（写进面板文案）：苹果 UA 不再含机型（只有 iPhone/iPad），
 * Android 新版 Chrome 型号被冻结为 K（真实型号只存在于国内壳浏览器与老内核），
 * Windows 不区分 10/11（区分需要 client hints opt-in，是独立二期）。
 */
export function parseDeviceDetail(ua: string | null | undefined): DeviceDetail {
  const value = (ua ?? "").slice(0, 512);
  const empty: DeviceDetail = { model: "", os: "", browser: "" };
  if (!value.trim()) return empty;

  // ---- 系统版本 ----
  let os = "";
  const android = /Android\s+(\d+)/i.exec(value);
  const ios = /(?:iPhone|iPad|iPod)[\s\S]*?OS\s+(\d+)_/i.exec(value);
  if (android) {
    os = `Android ${android[1]}`;
  } else if (ios) {
    os = /iPad/i.test(value) ? `iPadOS ${ios[1]}` : `iOS ${ios[1]}`;
  } else if (/HarmonyOS|OpenHarmony/i.test(value)) {
    const hn = /HarmonyOS\s*(\d+)?/i.exec(value);
    os = hn && hn[1] ? `HarmonyOS ${hn[1]}` : "HarmonyOS";
  } else if (/Windows/i.test(value)) {
    os = "Windows";
  } else if (/Macintosh|Mac OS X/i.test(value)) {
    os = "macOS";
  } else if (/CrOS/i.test(value)) {
    os = "ChromeOS";
  } else if (/Linux|X11/i.test(value)) {
    os = "Linux";
  }

  // ---- 设备型号 ----
  let model = "";
  if (android) {
    // 括号内逐段找 Android 后的型号段：可能是 "Android 13; SM-G991B Build/xxx"，
    // 也可能是国内壳的多段形态 "Android 12; zh-CN; V2242A Build/xxx"（语言段要先跳过）
    const parens = /\(([^)]*)\)/.exec(value)?.[1] ?? "";
    const segments = parens.split(";").map((s) => s.trim());
    const idx = segments.findIndex((s) => /^Android/i.test(s));
    if (idx >= 0) {
      for (let i = idx + 1; i < segments.length; i++) {
        const seg = segments[i].replace(/\s*Build\/.*$/i, "").trim();
        // 跳过冻结占位 K、WebView 标记 wv、语言段 zh-CN / en-US
        if (!seg || seg === "K" || /^wv$/i.test(seg) || /^[a-z]{2}(-[a-z]{2,4})?$/i.test(seg)) {
          continue;
        }
        model = seg.slice(0, 32);
        break;
      }
    }
  } else if (/iPhone/i.test(value)) {
    model = "iPhone";
  } else if (/iPad/i.test(value)) {
    model = "iPad";
  }
  // Macintosh 不标机型：iPadOS 13+ 桌面模式 UA 与 macOS 完全一致，任何「疑似」启发式
  // 都会把真实 Mac 浏览器（命中主体）误标（评审抓过），桌面端型号留空更诚实。

  // ---- 浏览器（主版本）。顺序关键：国内壳先判，否则全被兜底的 Chrome 吞掉 ----
  let browser = "";
  const pick = (re: RegExp, name: string): boolean => {
    const m = re.exec(value);
    if (m) {
      browser = m[1] ? `${name} ${m[1]}` : name;
      return true;
    }
    return false;
  };
  const matched =
    pick(/MicroMessenger\/(\d+)/i, "微信") ||
    // 手机 QQ（IM App）的 UA 也含 QQ/\d，但那不是浏览器——只认 MQQBrowser/QQBrowser
    pick(/(?:MQQ|QQ)Browser\/(\d+)/i, "QQ浏览器") ||
    pick(/UCBrowser\/(\d+)/i, "UC") ||
    pick(/Quark\/(\d+)/i, "夸克") ||
    // 百度 App（baiduboxapp）UA 历史上常不带版本，最后兜底只出名字
    pick(/baidubrowser\/(\d+)/i, "百度") ||
    pick(/baiduboxapp\/(\d+)/i, "百度") ||
    pick(/baiduboxapp|baidubrowser/i, "百度") ||
    pick(/HuaweiBrowser\/(\d+)/i, "华为浏览器") ||
    pick(/MiuiBrowser\/(\d+)/i, "小米浏览器") ||
    pick(/HeyTapBrowser\/(\d+)/i, "OPPO浏览器") ||
    pick(/VivoBrowser\/(\d+)/i, "vivo浏览器") ||
    pick(/Edg(?:e|iOS|A)?\/(\d+)/i, "Edge") ||
    pick(/(?:OPR|Opera)\/(\d+)/i, "Opera") ||
    pick(/SamsungBrowser\/(\d+)/i, "三星浏览器") ||
    pick(/FxiOS\/(\d+)/i, "Firefox") ||
    pick(/Firefox\/(\d+)/i, "Firefox") ||
    pick(/Chrome\/(\d+)/i, "Chrome") ||
    pick(/Version\/(\d+)[\s\S]*?Safari/i, "Safari") ||
    /Safari/i.test(value);
  if (matched && !browser) browser = "Safari";

  return { model, os, browser };
}

/** UA-CH 头（sec-ch-ua-*）：浏览器在安全上下文（HTTPS）且服务端声明过 Accept-CH 后才发送。 */
export type ClientHints = {
  /** sec-ch-ua-model，裸值带引号（如 `"HUAWEI P60"`），可伪造/超长，必须清洗 */
  model?: string | null;
  /** sec-ch-ua-platform（低熵头，默认发送）：Windows / Android / iOS / macOS / ChromeOS / Linux */
  platform?: string | null;
  /** sec-ch-ua-platform-version，如 "13.0.0"（Windows 11 的平台主版本 ≥13） */
  platformVersion?: string | null;
};

/**
 * 把 client hints 合并进 UA 解析结果——只补三个 UA 天然限制，不做口径翻新：
 * - model：非空（去引号后）即覆盖，修复新版安卓 Chrome 冻结 UA 的型号缺失；
 * - os：仅 Windows 按 platform-version 拆 10/11（Chromium：Win11 平台版本 ≥13，Win10 是 1-12）；
 *   Android/iOS/macOS 的 platform-version 一律不用——UA 已解析出大版本，覆盖会翻新历史口径；
 * - browser：故意不读 sec-ch-ua——低熵品牌表只有 Chromium/Google Chrome/Edge，国内壳
 *   （微信/QQ/UC）全显示成 Chromium，合并反而劣化 parseDeviceDetail 的壳优先结果。
 *
 * ch 是客户端可控输入：与 UA 同款清洗（去引号/截断 32），失败一律保留 base 原值。
 * 前提：UA-CH 仅在 HTTPS 生效；纯 HTTP 部署下 ch 头为空，函数等价于恒等。
 */
export function mergeClientHints(base: DeviceDetail, ch: ClientHints): DeviceDetail {
  const result: DeviceDetail = { ...base };
  const cleanModel = (ch.model ?? "")
    .trim()
    .replace(/^"+|"+$/g, "")
    .trim();
  // ch 是客户端可控输入：含 UA 结构特征（括号 / 分号 / Mozilla / Build / AppleWebKit /
  // Gecko）的值按伪造处理直接拒绝（真实机型如 "HUAWEI P60 Pro" 不含这些），保留 base 原值
  if (
    cleanModel &&
    !/[();]/.test(cleanModel) &&
    !/Mozilla|Build\/|AppleWebKit|Gecko\//i.test(cleanModel)
  ) {
    result.model = cleanModel.slice(0, 32);
  }

  const platform = (ch.platform ?? "").trim().replace(/^"+|"+$/g, "");
  const version = parseFloat((ch.platformVersion ?? "").trim().replace(/^"+|"+$/g, ""));
  if (platform === "Windows" && result.os === "Windows" && Number.isFinite(version)) {
    if (version >= 13) result.os = "Windows 11";
    else if (version >= 1) result.os = "Windows 10";
  }
  return result;
}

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
 * 中国大陆省级 IP 段的「大区粗分」表（兜底口径）。只收录主流运营商常见的 /8 或 /12 段，
 * 未命中一律 unknown。优先使用 geoip.ts 的精确省市；xdb 不可用或查询失败时回退到这里。
 * 数据刻意保持小、可审计，作为离线库缺失时的确定性兜底。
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
export function isLocalIp(ip: string): boolean {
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
 * IP → 地域大类（粗分兜底）。只认内置国内前缀表，未知返回 unknown（不猜、不把境外误标成大陆）。
 * 这是 GeoIP 不可用时的降级路径：正常路径由 geoip.ts 把 region 覆盖成精确省市/境外国家名。
 * `local` 是 clientIpFromHeaders 在 TRUST_PROXY 未配时的固定返回值；IPv6 不在内置表故归 unknown，
 * 由 GeoIP v6 库负责精确解析。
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

/** 判断已存的 region 是否是大区兜底值（含空串）：是则允许精确省市覆盖，否则保留原值。 */
export function isCoarseRegion(region: string): boolean {
  return !region || region === "unknown" || region in REGION_LABELS;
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
