/**
 * 平台推断注册表（网站升级方案 A3 / 纯函数）。
 *
 * 与 src/lib/ai.ts 的 detectPlatform() 保持同一口径：天猫→淘宝、百亿补贴→拼多多。
 * 这里把它抽成可复用、可测的注册表：显式平台 > 文本别名 > URL host > 空串。
 * 不抛异常、不改输入、正则无回溯风险（只做 includes / 限长字符串匹配）。
 */

const MAX_INPUT = 2000;

/** 有序别名表：先匹配到的优先。键为小写比较用的 needle，值为标准平台名。 */
export const PLATFORM_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["京东", "京东"],
  ["jd.com", "京东"],
  ["淘宝", "淘宝"],
  ["天猫", "淘宝"],
  ["taobao", "淘宝"],
  ["拼多多", "拼多多"],
  ["百亿补贴", "拼多多"],
  ["美团", "美团"],
  ["饿了么", "饿了么"],
  ["抖音", "抖音"],
  ["唯品会", "唯品会"],
  ["工行", "工行"],
  ["建行", "建行"],
];

/** URL host → 标准平台；只在文本别名未命中时使用。 */
export const PLATFORM_HOSTS: ReadonlyArray<readonly [string, string]> = [
  ["jd.com", "京东"],
  ["taobao.com", "淘宝"],
  ["tmall.com", "淘宝"],
  ["yangkeduo.com", "拼多多"],
  ["pinduoduo.com", "拼多多"],
  ["meituan.com", "美团"],
  ["ele.me", "饿了么"],
  ["douyin.com", "抖音"],
  ["vip.com", "唯品会"],
];

function safeText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.slice(0, MAX_INPUT).toLowerCase();
}

function matchAlias(text: string): string {
  for (const [needle, platform] of PLATFORM_ALIASES) {
    if (text.includes(needle.toLowerCase())) return platform;
  }
  return "";
}

function matchHost(url: string): string {
  for (const [host, platform] of PLATFORM_HOSTS) {
    if (url.includes(host)) return platform;
  }
  return "";
}

/**
 * 推断平台。
 * @param input.explicit 上游已给出的平台名（如采集源自带），非空时原样返回（不改写）
 * @param input.title / description 文本，按别名表命中
 * @param input.url 链接，按 host 表命中（大小写/协议/路径无关，只做子串）
 */
export function inferPlatform(input: {
  explicit?: string | null;
  title?: string | null;
  description?: string | null;
  url?: string | null;
}): string {
  const explicit = typeof input.explicit === "string" ? input.explicit.trim() : "";
  if (explicit) return explicit;

  const text = safeText(input.title) + " " + safeText(input.description);
  const byAlias = matchAlias(text);
  if (byAlias) return byAlias;

  return matchHost(safeText(input.url));
}
