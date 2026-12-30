/**
 * 全站 SEO 关键词单一真值源（纯模块，不依赖 Next / 数据库 / `@/` 别名）。
 *
 * 与 src/lib/seo-geo.ts 同风格：保持无副作用纯函数，可被
 * `node --experimental-strip-types` 直接 import 做行为断言与巡检。
 * 各页面只从本模块取词并按主题组装，避免关键词散落在十几个文件里各自漂移。
 */

/** 关键词分组：core / coupon / activity / content / platform / category / scene */
export const KEYWORD_GROUPS: Readonly<Record<string, readonly string[]>> = {
  core: [
    "线报",
    "羊毛",
    "薅羊毛",
    "优惠",
    "好价",
    "折扣",
    "特价",
    "促销",
    "白菜价",
    "捡漏",
    "返利",
    "省钱",
    "网购省钱",
    "每日线报",
    "实时线报",
    "优惠信息",
    "优惠活动",
    "今日优惠",
    "优惠码",
    "购物省钱",
    "省钱攻略",
    "每日精选",
    "特惠",
    "实惠",
    "福利",
  ],
  coupon: [
    "优惠券",
    "隐藏券",
    "满减券",
    "神券",
    "红包",
    "超级红包",
    "口令",
    "活动口令",
    "领券",
    "券后价",
    "补贴",
    "百亿补贴",
    "满减",
    "折扣券",
    "无门槛券",
    "领红包",
    "红包码",
    "补贴活动",
    "兑换码",
  ],
  activity: [
    "活动",
    "时间",
    "红包活动",
    "限时活动",
    "秒杀",
    "拼团",
    "预售",
    "大促",
    "双十一",
    "618",
    "年货节",
    "活动时间",
    "活动玩法",
    "活动入口",
    "节日促销",
    "双十二",
    "官方活动",
    "限时优惠",
    "活动攻略",
    "活动加码",
  ],
  content: [
    "评论",
    "采集线报",
    "线报内容",
    "用户评论",
    "评论内容",
    "发布时间",
    "最新线报",
    "历史线报",
    "线报标题",
    "活动内容",
    "活动详情",
    "频道订阅",
  ],
  platform: [
    "京东",
    "淘宝",
    "天猫",
    "拼多多",
    "唯品会",
    "抖音",
    "苏宁",
    "美团",
    "饿了么",
    "携程",
    "移动",
    "联通",
    "电信",
    "银行",
    "信用卡",
    "支付宝",
    "微信",
    "QQ",
    "银行优惠",
  ],
  category: [
    "数码",
    "家电",
    "手机",
    "电脑",
    "食品",
    "零食",
    "生鲜",
    "美妆",
    "母婴",
    "家居",
    "服饰",
    "鞋包",
    "纸巾",
    "日用品",
    "宠物",
    "图书",
    "运动",
    "汽车",
    "票务",
    "旅行",
    "话费",
    "会员",
    "外卖",
    "咖啡",
    "奶茶",
    "数码好价",
    "家电好价",
    "美妆护肤",
    "话费充值",
    "机票酒店",
  ],
  scene: [
    "学生党",
    "宝妈",
    "上班族",
    "家庭采购",
    "囤货",
    "今日最划算",
    "最低价排行",
    "好价排行",
    "推送通知",
    "微信推送",
    "QQ推送",
    "QQ群",
    "羊毛群",
    "捡漏群",
  ],
};

/** 与 seo-geo.ts 的 stripControlChars 同口径：剥离 C0/C1 控制符、双向覆写符与零宽字符 */
const CONTROL_CHARS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const URL_PATTERN = /https?:\/\/[^\s<>"'，。；）)]+/gi;
const WWW_PATTERN = /\bwww\.[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>"'，。；）)]*)?/gi;
const MAX_PAGE_KEYWORDS = 40;
const MAX_DESCRIPTION_LENGTH = 160;

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(CONTROL_CHARS, "")
    .replace(URL_PATTERN, " ")
    .replace(WWW_PATTERN, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueKeywords(parts: readonly (readonly string[])[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of parts) {
    for (const raw of group) {
      const word = cleanText(raw);
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
    }
  }
  return out;
}

/** 全站核心词（单一真值源，按 core → coupon → activity → content → platform → category → scene 排序） */
export const SITE_CORE_KEYWORDS: readonly string[] = uniqueKeywords([
  KEYWORD_GROUPS.core,
  KEYWORD_GROUPS.coupon,
  KEYWORD_GROUPS.activity,
  KEYWORD_GROUPS.content,
  KEYWORD_GROUPS.platform,
  KEYWORD_GROUPS.category,
  KEYWORD_GROUPS.scene,
]);

/** JSON-LD / 纯文本等需要逗号分隔字符串的场景统一取此值 */
export const SITE_KEYWORD_TEXT: string = SITE_CORE_KEYWORDS.join(",");

/**
 * 展平任意层级的页面主题词：去空、去控制字符、大小写不敏感去重保序、上限 40 个。
 */
export function pageKeywords(
  ...parts: (string | readonly string[] | undefined | null)[]
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (part == null) continue;
    const items: readonly (string | undefined | null)[] = typeof part === "string" ? [part] : part;
    for (const item of items) {
      if (typeof item !== "string") continue;
      const word = cleanText(item);
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
      if (out.length >= MAX_PAGE_KEYWORDS) return out;
    }
  }
  return out;
}

/** 从采集时间（如 `2026-12-30 10:00:00` / ISO 串）提取 YYYY-MM-DD，非法则返回空串 */
function dateOnly(raw?: string): string {
  const match = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(cleanText(raw));
  if (!match) return "";
  return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

/** 活动页 description：标题 + 平台 + 起止时间 + 口令/内容摘要，<=160 字、无裸 URL 与控制字符 */
export function describeActivity(a: {
  title: string;
  platform?: string;
  code?: string;
  start_at?: string;
  end_at?: string;
  content?: string;
  official?: number;
}): string {
  const title = cleanText(a?.title);
  const platform = cleanText(a?.platform);
  const code = cleanText(a?.code);
  const content = cleanText(a?.content);
  const start = dateOnly(a?.start_at);
  const end = dateOnly(a?.end_at);
  const official = a?.official === 1;

  if (!title && !platform && !code && !content && !start && !end) return "红包活动";

  const lead = (title || "红包活动").slice(0, 60);
  const meta: string[] = [];
  if (platform) meta.push(`${platform.slice(0, 20)}平台`);
  if (official) meta.push("官方活动");
  if (start && end) meta.push(`活动时间：${start} 至 ${end}`);
  else if (start) meta.push(`活动时间：${start} 起`);
  else if (end) meta.push(`活动时间：截止 ${end}`);
  if (code) meta.push(`活动口令：${code.slice(0, 28)}`);

  const base = `${lead}${meta.length ? `（${meta.join("；")}）` : ""}`;
  if (!content) return base.slice(0, MAX_DESCRIPTION_LENGTH);
  const summaryPrefix = "活动内容：";
  const room = MAX_DESCRIPTION_LENGTH - base.length - summaryPrefix.length;
  if (room <= 0) return base.slice(0, MAX_DESCRIPTION_LENGTH);
  const summary = content.length > room ? `${content.slice(0, Math.max(0, room - 1))}…` : content;
  return `${base}${summaryPrefix}${summary}`.slice(0, MAX_DESCRIPTION_LENGTH);
}
