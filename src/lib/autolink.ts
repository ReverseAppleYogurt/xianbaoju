/**
 * 「无商品购买链接帖」的兜底挂链（autolink）：按标题关键词在拼多多联盟搜唯一候选商品，
 * 现场生推广链写进 post_links。根治「线报帖没链接、详情页没有购买按钮」。
 *
 * 边界约定（与 affiliate.ts / affiliate-store.ts 的分层一致）：
 * - 本模块**不 import db.ts**：判据全部是可独立单测的纯函数；网关调用只经 pdd-union.ts
 *   （QPS 限流 / TTL 缓存 / SSRF 校验 / 白名单守卫都在那边复用）；
 * - 写库只走 affiliate-store.ts 的 storeAffiliateLinks 收口（归一化 UPDATE + 白名单过滤）；
 * - 开关关闭或任一前置不满足 = **零请求零写库**，任何异常 catch 降级返回 0，
 *   绝不影响入库主流程。
 *
 * 严格口径（宁缺毋滥）：
 * 1. 只兜底「真没链」的帖：post_links 无任何 provider!='' 行，且无商品域 raw 链接；
 * 2. 标题（或 content 首行）要能抽出价格数字；命中活动词黑名单直接不触发；
 * 3. 关键词 = 标题去价格串与标点后的品牌+规格词（保留原始 token 序列）；
 * 4. 候选闸门：前 10 条内标题 token 全部出现在商品名，且 |现价-帖价|/帖价 ≤ 30%；
 * 5. 通过全部闸门的候选必须唯一才挂（0 个或 ≥2 个都 skip 并记录原因）；
 * 6. 每帖最多 1 条 provider='pdd' 行；target_url 必须过 host/pid/goods_sign 守卫。
 */
import { convertPddLinks, readPddUnionConfig, searchPddGoodsByKeyword } from "./pdd-union.ts";
import type { PddDeps, PddUnionConfig } from "./pdd-union.ts";
import { safeHost } from "./allowlist.ts";
import { createFetchTransport } from "./jd-union.ts";
import type { Transport } from "./jd-union.ts";

/** 帖价与候选现价的最大相对偏差：|现价-帖价|/帖价 ≤ 30% */
export const AUTOLINK_PRICE_TOLERANCE = 0.3;
/** pdd.ddk.goods.search 只看前 10 条候选 */
export const AUTOLINK_SEARCH_PAGE_SIZE = 10;
/** 目标 host 守卫：推广链必须落在多多移动端商品域 */
export const AUTOLINK_TARGET_HOST = "mobile.yangkeduo.com";

/**
 * 活动词黑名单：命中任一词就不触发 autolink（这些帖没有「唯一商品」可挂）。
 * 常量数组，后续可用配置扩展。
 */
export const AUTOLINK_BLOCKLIST_WORDS: readonly string[] = [
  "签到",
  "抽奖",
  "红包",
  "活动",
  "线报",
  "教程",
  "软件",
  "攻略",
  "邀请",
  "兼职",
  "返利",
];

/** 触发判定用的商品域：post_links 里已有这些域的 raw 链接就不兜底 */
const PRODUCT_HOSTS: readonly string[] = [
  "jd.com",
  "taobao.com",
  "tmall.com",
  "yangkeduo.com",
  "pinduoduo.com",
  "uland.com",
];

/**
 * 价格模式：宽松匹配 `<数字>元`。要求价格数字前不是数字/小数点，避免把
 * `119.9元` 拆成 `9.9`；「到手价 19.9元」「19.9元包邮」「【19.9元】」都能抽出。
 */
const PRICE_RE = /(?:^|[^\d.])(\d+(?:\.\d+)?)元/g;

/** 标题分词：只保留长度 ≥2 的中文/字母/数字连续段 */
const TOKEN_RE = /[\u4e00-\u9fa5A-Za-z0-9]+/g;

function env(name: string): string {
  const value = process.env[name];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export type AutolinkConfig = { pdd: PddUnionConfig };

/**
 * 双开关 + 上游凭据全部就绪才启用：AUTOLINK_ENABLED=1 且 AUTOLINK_PDD_ENABLED=1
 * 且 readPddUnionConfig() 非 null。任一不满足返回 null（零请求零写库）。
 */
export function readAutolinkConfig(): AutolinkConfig | null {
  if (env("AUTOLINK_ENABLED") !== "1") return null;
  if (env("AUTOLINK_PDD_ENABLED") !== "1") return null;
  let pdd: PddUnionConfig | null = null;
  try {
    pdd = readPddUnionConfig();
  } catch {
    pdd = null;
  }
  return pdd ? { pdd } : null;
}

/** 从文本抽第一个 `<数字>元` 价格（元）；抽不出返回 null */
export function extractPostPrice(text: string): number | null {
  const src = typeof text === "string" ? text : "";
  if (!src) return null;
  PRICE_RE.lastIndex = 0;
  const match = PRICE_RE.exec(src);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 活动词黑名单命中判定（词表见 AUTOLINK_BLOCKLIST_WORDS） */
export function hasBlocklistWord(text: string): boolean {
  const src = typeof text === "string" ? text : "";
  if (!src) return false;
  return AUTOLINK_BLOCKLIST_WORDS.some((word) => src.includes(word));
}

/**
 * 标题 → 品牌+规格 token 序列：去掉 `<数字>元` 价格串与全部标点，
 * 保留长度 ≥2 的中文/字母数字词，维持原始顺序。
 */
export function extractTitleTokens(title: string): string[] {
  const src = typeof title === "string" ? title : "";
  if (!src) return [];
  const cleaned = src.replace(/\d+(?:\.\d+)?元/g, " ");
  const out: string[] = [];
  for (const match of cleaned.matchAll(TOKEN_RE)) {
    const token = match[0];
    if (Array.from(token).length < 2) continue;
    out.push(token);
  }
  return out;
}

/** 长中文 token 的 bigram 最低覆盖率（容忍促销尾词与词序差异，仍要求规格数字逐一精确出现） */
export const AUTOLINK_BIGRAM_CONTAINMENT = 0.75;

function normalizeMatchText(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/** 长 token 内的规格数字锚点（如 3瓶 / 860g / 145ml）；价格串已在分词前剔除 */
function extractSpecAnchors(normalizedToken: string): string[] {
  return (
    normalizedToken.match(
      /\d+(?:\.\d+)?(?:ml|kg|g|l|cm|mm|度|罐|瓶|袋|盒|件|包|支|条|片|枚|个|本|册|提|箱|w|mah)/g
    ) ?? []
  );
}

/**
 * 候选 token 匹配：短 token（纯拉丁/数字或 ≤3 字）精确包含；
 * ≥4 字中文 token 要求 ①内部全部规格锚点精确出现（防 3瓶 误配单瓶）②bigram 覆盖率 ≥ 0.75。
 */
export function candidateMatchesTokens(tokens: readonly string[], goodsName: string): boolean {
  const name = typeof goodsName === "string" ? normalizeMatchText(goodsName) : "";
  if (!name || !tokens.length) return false;
  return tokens.every((raw) => {
    const token = normalizeMatchText(raw);
    if (!token) return false;
    const chars = Array.from(token);
    if (!/[一-龥]/.test(token) || chars.length < 4) return name.includes(token);
    for (const spec of extractSpecAnchors(token)) {
      if (!name.includes(spec)) return false;
    }
    const grams = new Set<string>();
    for (let i = 0; i < chars.length - 1; i += 1) grams.add(chars[i]! + chars[i + 1]!);
    let hit = 0;
    for (const g of grams) if (name.includes(g)) hit += 1;
    return grams.size > 0 && hit / grams.size >= AUTOLINK_BIGRAM_CONTAINMENT;
  });
}

/** 价格闸门：|现价-帖价|/帖价 ≤ tolerance（帖价/candidate 价非法都算不过） */
export function priceWithinTolerance(
  candidateYuan: number | null,
  postYuan: number,
  tolerance: number = AUTOLINK_PRICE_TOLERANCE
): boolean {
  if (!Number.isFinite(candidateYuan ?? NaN) || (candidateYuan ?? 0) <= 0) return false;
  if (!Number.isFinite(postYuan) || postYuan <= 0) return false;
  return Math.abs((candidateYuan as number) - postYuan) / postYuan <= tolerance + 1e-9;
}

/** post_links.raw_url 是否落在商品域（jd/淘宝系/多多系/uland）——有则不兜底 */
export function isProductDomainRawUrl(rawUrl: string): boolean {
  const host = safeHost(rawUrl);
  if (!host) return false;
  return PRODUCT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** target_url 守卫：host 必须 mobile.yangkeduo.com，且 query 同时带 pid 与 goods_sign */
export function isPddPromotionTarget(targetUrl: string): boolean {
  try {
    const url = new URL(String(targetUrl ?? ""));
    if (url.protocol !== "https:") return false;
    if (url.hostname.toLowerCase() !== AUTOLINK_TARGET_HOST) return false;
    if (url.username || url.password) return false;
    const pid = url.searchParams.get("pid");
    const goodsSign = url.searchParams.get("goods_sign");
    return Boolean(pid && goodsSign);
  } catch {
    return false;
  }
}

export type AutolinkCandidate = {
  goodsId: string | null;
  goodsSign: string | null;
  goodsName: string;
  priceYuan: number | null;
};

/** canonical 商品页：转链输入与 post_links.raw_url 用同一条 */
export function goodsPageUrl(candidate: AutolinkCandidate): string {
  return `https://mobile.yangkeduo.com/goods.html?goods_id=${candidate.goodsId}&goods_sign=${encodeURIComponent(
    String(candidate.goodsSign ?? "")
  )}`;
}

export type AutolinkGate =
  | {
      pass: false;
      reason: string;
      keyword: string;
      tokens: readonly string[];
      postPrice: number | null;
    }
  | { pass: true; reason: ""; keyword: string; tokens: readonly string[]; postPrice: number };

/**
 * 标题门槛（判据 2/3）：抽出价格 → 黑名单 → 分词出关键词。
 * 价格优先取标题，取不到再看 content 首行；黑名单对两处都生效。
 */
export function autolinkGate(input: { title: string; content?: string | undefined }): AutolinkGate {
  const title = typeof input.title === "string" ? input.title : "";
  const content = typeof input.content === "string" ? input.content : "";
  const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const postPrice = extractPostPrice(title) ?? extractPostPrice(firstLine);
  if (postPrice === null) {
    return { pass: false, reason: "no_price", keyword: "", tokens: [], postPrice: null };
  }
  if (hasBlocklistWord(title) || (firstLine && hasBlocklistWord(firstLine))) {
    return { pass: false, reason: "blocklist", keyword: "", tokens: [], postPrice };
  }
  const tokens = extractTitleTokens(title);
  if (!tokens.length) {
    return { pass: false, reason: "no_tokens", keyword: "", tokens, postPrice };
  }
  return { pass: true, reason: "", keyword: tokens.join(" "), tokens, postPrice };
}

export type AutolinkDecision =
  | { action: "skip"; reason: string; keyword: string }
  | { action: "link"; keyword: string; candidate: AutolinkCandidate; rawUrl: string };

/**
 * 候选闸门（判据 4/5）：token 全命中 + 价差 ≤30%，通过全部闸门的候选必须唯一。
 * 0 个（no_candidate）或 ≥2 个（ambiguous_candidates）都 skip；缺 goods_id/goods_sign
 * 的候选直接淘汰（生不出 canonical 商品页）。
 */
export function selectAutolinkCandidate(
  gate: AutolinkGate,
  candidates: readonly AutolinkCandidate[] | undefined
): AutolinkDecision {
  if (!gate.pass) return { action: "skip", reason: gate.reason, keyword: gate.keyword };
  const passing = (candidates ?? []).filter(
    (c) =>
      candidateMatchesTokens(gate.tokens, c.goodsName) &&
      priceWithinTolerance(c.priceYuan, gate.postPrice)
  );
  if (passing.length === 0) {
    return { action: "skip", reason: "no_candidate", keyword: gate.keyword };
  }
  if (passing.length > 1) {
    return { action: "skip", reason: "ambiguous_candidates", keyword: gate.keyword };
  }
  const candidate = passing[0]!;
  if (!candidate.goodsId || !candidate.goodsSign) {
    return { action: "skip", reason: "missing_goods_identity", keyword: gate.keyword };
  }
  return { action: "link", keyword: gate.keyword, candidate, rawUrl: goodsPageUrl(candidate) };
}

/** 一次性判定（标题门槛 + 候选闸门）：纯单测主入口 */
export function evaluateAutolink(input: {
  title: string;
  content?: string | undefined;
  candidates: readonly AutolinkCandidate[] | undefined;
}): AutolinkDecision {
  return selectAutolinkCandidate(autolinkGate(input), input.candidates);
}

export type AutolinkOutcome = {
  /** 挂链成功时给出 canonical rawUrl 与过守卫的 target_url；写库由调用方走 storeAffiliateLinks */
  link: { rawUrl: string; targetUrl: string } | null;
  /** skip/失败原因；disabled = 开关关闭（不打日志，零请求零写库） */
  reason: string;
};

/** 任一输入 signal 先 abort 即 abort：Node 22 用内置 AbortSignal.any，缺失时用最小组合兜底 */
function combineAbortSignals(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * 预算到点即断流的 transport 包装：autolink 是入库链路的最后一环，
 * 与 convertAffiliateLinks 的 boundedTransport 同一语义：把剩余预算压进 req.signal，
 * 单请求 timeoutMs 与整轮 deadline 取更早到期者，超预算直接走 failed 分支。
 */
function deadlineTransport(deadline: number | undefined, transport: Transport): Transport {
  if (deadline === undefined) return transport;
  return async (req) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: 0, text: "" };
    const budgetSignal = AbortSignal.timeout(Math.max(300, remaining));
    const signals = [budgetSignal];
    if (req.signal) signals.push(req.signal);
    return transport({ ...req, signal: combineAbortSignals(...signals) });
  };
}

/**
 * 兜底挂链编排：门槛 → 关键词搜索（或注入候选）→ 唯一候选闸门 → 现场生推广链 → 守卫。
 * 任何异常都降级为不挂链（reason=error），调用方主流程不受影响。
 */
export async function autolinkPdd(input: {
  title: string;
  content?: string | undefined;
  postId?: number | null | undefined;
  /** 未传则现场 readAutolinkConfig()；显式传 null 表示禁用（零请求） */
  config?: AutolinkConfig | null | undefined;
  /** 注入候选则不发搜索请求；注入 search 则用它替代 searchPddGoodsByKeyword */
  candidates?: readonly AutolinkCandidate[] | undefined;
  search?: ((keyword: string) => Promise<readonly AutolinkCandidate[]>) | undefined;
  pdd?: Partial<PddDeps> | undefined;
  /** 整轮入库预算的截止时间（毫秒时间戳），到点不再发新请求 */
  deadline?: number | undefined;
  /** skip 原因落 console（JSON 一行），测试可关 */
  quiet?: boolean | undefined;
}): Promise<AutolinkOutcome> {
  try {
    const config = input.config !== undefined ? input.config : readAutolinkConfig();
    if (!config) return { link: null, reason: "disabled" };
    const skip = (reason: string): AutolinkOutcome => {
      if (!input.quiet) {
        console.info(
          JSON.stringify({ event: "autolink_skip", postId: input.postId ?? null, reason })
        );
      }
      return { link: null, reason };
    };

    const gate = autolinkGate(input);
    if (!gate.pass) return skip(gate.reason);

    let candidates: readonly AutolinkCandidate[] = input.candidates ?? [];
    if (input.candidates === undefined) {
      const search =
        input.search ??
        ((keyword: string) =>
          searchPddGoodsByKeyword(
            keyword,
            {
              ...input.pdd,
              config: config.pdd,
              transport: deadlineTransport(
                input.deadline,
                input.pdd?.transport ?? createFetchTransport()
              ),
            },
            { deadline: input.deadline, pageSize: AUTOLINK_SEARCH_PAGE_SIZE }
          ));
      candidates = await search(gate.keyword);
    }

    const decision = selectAutolinkCandidate(gate, candidates);
    if (decision.action === "skip") return skip(decision.reason);

    const results = await convertPddLinks(decision.rawUrl, {
      ...input.pdd,
      config: config.pdd,
      transport: deadlineTransport(input.deadline, input.pdd?.transport ?? createFetchTransport()),
    });
    const hit = results.find((r) => r.status === "converted" && r.targetUrl);
    if (!hit?.targetUrl) return skip("convert_failed");
    if (!isPddPromotionTarget(hit.targetUrl)) return skip("target_rejected");
    return { link: { rawUrl: decision.rawUrl, targetUrl: hit.targetUrl }, reason: "" };
  } catch {
    return { link: null, reason: "error" };
  }
}
