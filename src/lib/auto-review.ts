/**
 * 全自审判定引擎（用户选定档：规则 + AI 直接判定并自动通过/删除，人只看日志）。
 *
 * 设计原则（对应 constraints 铁律「最短路径=正确路径」）：
 * 1. 纯函数、不碰数据库/网络；AI 通过 opts.ai 注入，便于无 Key 环境回归测试。
 * 2. 硬闸门先全部算完，命中即 delete —— AI 根本不会被调用，自然无法翻案。
 * 3. 无 AI_API_KEY 时调用方不注入 ai，engine 如实写 "rule"，绝不谎称 "rule+ai"。
 * 4. source_url 是采集源详情页（cjx8.com / news.ixbk.net），不是商品链接，
 *    绝不拿转链白名单判它；外链诱导只针对 content 里用户可见的链接与话术。
 */
import { hasRisk } from "./ai.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { plainText } from "./html.ts";

export type ReviewAction = "approve" | "delete" | "keep";

export type ReviewSignal = {
  deal: boolean;
  junk: boolean;
  risk: boolean;
  priceAnomaly: boolean;
  length: number;
  badLink: boolean;
};

export type ReviewVerdict = {
  action: ReviewAction;
  reasons: string[];
  engine: "rule" | "rule+ai";
  signal: ReviewSignal;
};

export type AiJudge = (input: {
  title: string;
  content: string;
  platform: string;
}) => Promise<ReviewAction>;

export type ReviewOptions = {
  ai?: AiJudge;
  minLength?: number;
};

/**
 * 优惠信号分两级（2026-11-22 shadow 抽查纠偏）：
 * - 硬信号带数字/明确机制词：可据以自动 approve。
 * - 软信号（券/优惠/红包/便宜/秒杀…）单独出现不足以放行：社会新闻正文里
 *   讨论「打折/红包」、软文写「羊毛」都会命中旧版 STRONG_DEAL_RE 被误放行。
 * 因此 approve 只认 HARD_DEAL_RE；软信号留给 AI 二判/人工。
 */
// 【7.81】/【26起】是采集线报最常见的价格标注格式，必须算硬信号，
// 否则大量真好价因「仅有软信号」被误转人工（2026-11-22 二轮 shadow 发现）。
const HARD_DEAL_RE =
  /([¥￥]\s*\d+|\d+(?:\.\d+)?\s*元|\d+(?:\.\d+)?\s*折|【\s*\d+(?:\.\d+)?\s*(?:起|元)?\s*】|立减\s*\d+|满\s*\d+\s*减|到手\s*\d+|券后\s*\d+|满减|直降\s*\d+|补贴\s*\d+|拍\s*\d+\s*件)/;
const SOFT_DEAL_RE =
  /(券|折|立减|到手|补贴|津贴|秒杀|特价|直降|清仓|免单|口令|密令|红包|优惠|免配送费|半价|便宜)/;
/**
 * 噪音信号：去掉单字「蹲」（2026-11-22 抽查：生活帖/攻略帖含「蹲券/蹲好价」被误删 4 条）。
 * 保留抽奖/助力/接龙等强噪音；「蹲XXX」若确为营销话术，交给 AI 二判/人工，不直接删。
 */
const JUNK_RE = /(\/\/@|抽奖|抽中|抽到|好运来袭|洗洗眼|复活|助力|接龙|互粉|帮我|我猜对)/;

/** 新闻/社会叙事语境：标题含这些词时，正文里的金额/折扣多是报道内容而非线报 */
const NEWS_CONTEXT_RE = /(被抓|判刑|通报|调查|据报道|新闻|警方|法院|判决|辟谣)/;

function hasHardDeal(text: string): boolean {
  return testRe(HARD_DEAL_RE, text);
}
function hasSoftDeal(text: string): boolean {
  return testRe(SOFT_DEAL_RE, text);
}

/** 私域交易诱导话术：必须与可疑外链同时出现才算 badLink，避免误杀正文里的正常客服提示 */
const INDUCE_RE = /(加微信|加威信|微信号|私聊|私信我|扫码(?:加|领|进)|二维码)/;
/** 非白名单但常见的可疑跳转域（短链/一次性域），仅作「诱导」辅助判据，不作商品链接白名单 */
const SUSPECT_HOST_RE =
  /(?:[a-z0-9-]+\.)+(?:top|xyz|cc|tk|club|icu|pw|sbs|click)\b|(?:dwz|t)\.cn\/[a-z0-9]{4,}/i;
const URL_RE = /https?:\/\/[^\s"'<>，。！？、；：（）【】《》]+/g;

const DEFAULT_MIN_LENGTH = 12;
const AI_TIMEOUT_MS = 8_000;

function testRe(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

/**
 * 价格异常扩展版：原价别名 + 数字格式（含千分位）+ 倍数阈值。
 * 只用于「硬闸门」，宁可漏一点也不误杀正常好价；返回 true 表示明显错价/引流。
 */
export function isPriceAnomaly(price: number | null, title: string): boolean {
  if (price === null || !Number.isFinite(price) || price <= 0) return false;
  const originMatch = title.match(
    /(?:原价|市场价|日常价|专柜价|划线价|吊牌价)\s*[¥￥]?\s*(\d[\d,]*(?:\.\d{1,2})?)/
  );
  if (!originMatch) return false;
  const origin = Number(originMatch[1].replace(/,/g, ""));
  if (!Number.isFinite(origin) || origin <= 0) return false;
  // 现价 ≤ 原价 5% 且绝对差 ≥ 10 元，视为引流错价；0.5 折及以下单独判
  return (
    (price <= origin * 0.05 && origin - price >= 10) ||
    /(?:0\.[0-5]|低于[一二三四五]折)\s*折/.test(title)
  );
}

/** content 中是否出现「诱导私域联系方式 + 非白名单可疑跳转」的组合 */
export function hasBadLink(content: string): boolean {
  const text = plainText(content, 4000);
  if (!testRe(INDUCE_RE, text)) return false;
  const urls = text.match(URL_RE) ?? [];
  for (const url of urls) {
    try {
      // 合法商品/平台链接（在白名单内）不算诱导；可疑域或无法解析的跳转才算
      if (isAllowedUrl(url)) continue;
      if (testRe(SUSPECT_HOST_RE, url)) return true;
    } catch {
      return true;
    }
  }
  // 纯话术诱导（无链接但要求加微信/扫码）也算
  return urls.length === 0 && testRe(INDUCE_RE, text);
}

/**
 * 判定一条待审核帖子。所有 delete 理由都可解释（reasons 非空）；
 * 信号模糊时才有条件调用 AI，AI 返回 keep 或抛错都转人工（keep）。
 */
export async function judgePost(
  post: {
    title: string;
    content: string;
    price: number | null;
    platform: string;
  },
  opts: ReviewOptions = {}
): Promise<ReviewVerdict> {
  const title = String(post.title ?? "");
  const content = String(post.content ?? "");
  const combined = `${title} ${content}`;
  const minLength = opts.minLength ?? DEFAULT_MIN_LENGTH;
  const length = title.replace(/\s+/g, "").length;

  // ---- 硬闸门（AI 与强信号都不得翻案）----
  const hard: string[] = [];
  if (hasRisk(combined)) hard.push("命中风险词（赌博/博彩/套现/刷单等）");
  if (testRe(JUNK_RE, combined)) hard.push("命中抽奖/助力/接龙等噪音信号");
  if (isPriceAnomaly(post.price ?? null, title)) hard.push("价格异常（原价与现价严重背离/超低折）");
  if (hasBadLink(content)) hard.push("含私域交易诱导话术或非白名单可疑跳转");
  if (length < minLength) hard.push(`标题过短（${length} < ${minLength} 字）`);
  if (hard.length > 0) {
    return {
      action: "delete",
      reasons: hard,
      engine: "rule",
      signal: {
        deal: hasHardDeal(combined),
        junk: testRe(JUNK_RE, combined),
        risk: hasRisk(combined),
        priceAnomaly: isPriceAnomaly(post.price ?? null, title),
        length,
        badLink: hasBadLink(content),
      },
    };
  }

  const deal = hasHardDeal(combined);
  const newsContext = testRe(NEWS_CONTEXT_RE, `${title} ${content.slice(0, 80)}`);

  // ---- 明确好价：规则直接放行，不调用 AI ----
  // 新闻语境下的金额/折扣是报道内容；仅有软信号（券/优惠/红包）也不足以自动放行。
  if (deal && !newsContext) {
    return {
      action: "approve",
      reasons: ["命中价格/优惠/券/到手等明确优惠信号，且未命中任何硬闸门"],
      engine: "rule",
      signal: {
        deal: true,
        junk: false,
        risk: false,
        priceAnomaly: false,
        length,
        badLink: false,
      },
    };
  }

  // ---- 信号模糊：仅有 AI 时才二判；无 AI 一律 keep 转人工 ----
  if (!opts.ai) {
    const hint = newsContext
      ? "命中新闻/社会叙事语境，正文金额不视为线报"
      : hasSoftDeal(combined)
        ? "仅有软优惠信号（券/优惠/红包等），不足以自动放行"
        : "无明确优惠信号且未命中硬闸门";
    return {
      action: "keep",
      reasons: [`${hint}，无 AI 判定，转人工`],
      engine: "rule",
      signal: {
        deal: false,
        junk: false,
        risk: false,
        priceAnomaly: false,
        length,
        badLink: false,
      },
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const verdict = await Promise.race([
      opts.ai({ title, content, platform: post.platform }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("AI 判定超时")), AI_TIMEOUT_MS);
      }),
    ]);
    if (verdict === "approve" || verdict === "delete" || verdict === "keep") {
      if (timer) clearTimeout(timer);
      return {
        action: verdict,
        reasons: [`AI 二判（信号模糊地带）：${verdict}`],
        engine: "rule+ai",
        signal: {
          deal: false,
          junk: false,
          risk: false,
          priceAnomaly: false,
          length,
          badLink: false,
        },
      };
    }
    if (timer) clearTimeout(timer);
    return {
      action: "keep",
      reasons: ["AI 返回非法结果，转人工"],
      engine: "rule",
      signal: {
        deal: false,
        junk: false,
        risk: false,
        priceAnomaly: false,
        length,
        badLink: false,
      },
    };
  } catch (err) {
    if (timer) clearTimeout(timer);
    return {
      action: "keep",
      reasons: [`AI 判定失败，转人工：${(err as Error).message}`],
      engine: "rule",
      signal: {
        deal: false,
        junk: false,
        risk: false,
        priceAnomaly: false,
        length,
        badLink: false,
      },
    };
  }
}
