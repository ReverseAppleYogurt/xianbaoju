/**
 * 联盟转链统一入口：京东 / 拼多多 / 淘宝三条线按同一契约产出结果。
 *
 * 设计要点：
 * 1. 未配置的平台**零请求**：先看 config，null 直接返回空数组，不解析短链、不发 API。
 * 2. 三条线互相独立并行，且**各自兜住异常**：任一平台炸掉只丢自己那一路，不影响另外两路，
 *    也不会让调用方（入库主流程）拿到 rejected promise。
 * 3. 整轮共享一个预算（默认 8s）：超预算后新的网络调用直接失败，避免一帖 8 条短链把
 *    ingestBatch / /api/import 拖到分钟级。上游任意短链（t.cn / dwz.cn / 3.cn 等）与
 *    来源站同源中转页由 inbound-links.ts 判定、resolveInboundCandidates 并发解析回官方
 *    落地页后才交给 provider；商店首页/非商品落地页在消费预算前即排除，有效输出 ≤ AFFILIATE_MAX_LINKS，
 *    整轮 resolver 尝试次数另有 MAX_RESOLVER_ATTEMPTS 硬上界防请求风暴。
 * 4. 只有 status === "converted" 且 targetUrl 存在的结果，调用方才允许写 post_links。
 * 5. 归因位统一为 `post_<id>`：京东 subUnionId、拼多多 custom_parameters、淘宝旧 method
 *    的 relation_id；淘宝万能转链接口不接受 relation_id（实测 code=15/sub_code=52），
 *    该路径不下发归因位，按 adzone 归因。
 */
import {
  createFetchTransport,
  convertJdShortLinks,
  extractJdMaterialId,
  isJdShortLink,
  readJdUnionConfig,
  stripTrackingParams,
} from "./jd-union.ts";
import type {
  ConvertResult,
  Deps as JdDeps,
  JdUnionConfig,
  ResolveShortLink,
  Transport,
} from "./jd-union.ts";
import { convertPddLinks, readPddUnionConfig } from "./pdd-union.ts";
import type { PddDeps, PddUnionConfig } from "./pdd-union.ts";
import { convertTbLinks, defaultTbPageFetcher, readTbUnionConfig } from "./tb-union.ts";
import type { TbDeps, TbPageFetcher, TbUnionConfig } from "./tb-union.ts";
import { resolveShortLink } from "./shortlink.ts";
import { isAllowedUrl, safeHost } from "./allowlist.ts";
import { isShopHost, isShopProductOrActivityPage, isUpstreamAffiliateLink } from "./shop-link.ts";
import { isJingfenDetailUrl } from "./jd-union-pure.ts";
import {
  embeddedTargetOf,
  extractInboundUrls,
  isKnownShortenerUrl,
  isSourceRedirectUrl,
} from "./inbound-links.ts";
import { isWeiboShopUrl, resolveWeiboShopLink } from "./weibo-shop.ts";
import type { WeiboShopFetchNoRedirect, WeiboShopFetchText } from "./weibo-shop.ts";
import { extractWeiboPostLinks, resolveWeiboPostCandidates } from "./weibo-post-link.ts";
import type { WeiboPostResolve } from "./weibo-post-link.ts";

export type AffiliateProvider = "jd" | "pdd" | "tb";

/**
 * 单帖转链上限：统一入口与三个平台共用同一数值。
 * 平台侧因 affiliate.ts 反向依赖本模块，保留本地常量，由 tests/affiliate.test.ts 锁定同值。
 */
export const AFFILIATE_MAX_LINKS = 8;

/**
 * 正文 URL 扫描窗口：只限制 extractInboundUrls 扫描多少条正文 URL，不等于 resolver/输出上限。
 * 正文前 8 个普通链接（example.com 等）不参与 inbound 解析，若只扫 8 条会把后面的 3.cn
 * 等短链直接挤出候选；放大到 64 后由 evaluate 的 controlled 过滤筛掉普通链接，
 * resolver 调用与最终产出仍由 AFFILIATE_MAX_LINKS=8 硬限制。
 */
const INBOUND_SCAN_LIMIT = 64;

export type AffiliateLink = {
  provider: AffiliateProvider;
  rawUrl: string;
  status: ConvertResult["status"];
  targetUrl?: string;
  /** 未转链原因（如主站 SKU 需要 sceneId=2）；仅用于观测，调用方仍只看 converted + targetUrl */
  reason?: ConvertResult["reason"];
  /** 详情页按钮文案：说清「点去哪儿」，不再笼统写「直达链接」 */
  label: string;
};

const LABELS: Record<AffiliateProvider, string> = {
  jd: "去京东购买",
  pdd: "去拼多多购买",
  tb: "去淘宝购买",
};

/** 单帖转链默认预算：宁可这帖先不转、交给 backfill 补，也不能拖垮整批入库 */
const DEFAULT_BUDGET_MS = 8_000;

export type AffiliateDeps = {
  /** 未传则按 postId 生成 post_<id>；显式传 "" 表示不下发归因位 */
  subUnionId?: string | undefined;
  /** 整轮转链预算（毫秒），默认 8000；到点后新的网络调用直接失败 */
  budgetMs?: number | undefined;
  transport?: Transport | undefined;
  resolveShortLink?: ResolveShortLink | undefined;
  jd?: Partial<JdDeps> | undefined;
  pdd?: Partial<PddDeps> | undefined;
  tb?: Partial<TbDeps> | undefined;
  /**
   * 正文之外的候选链接（item.url / sourceUrl / 导入前剥掉的锚点 href）。
   * 只收白名单商品域与 u.jd.com 真短链；聚合站详情页与上游归因链会被丢掉。
   */
  extraUrls?: readonly (string | null | undefined)[] | undefined;
  /**
   * 条目来源页 URL（item.url / sourceUrl）。只从这些 URL 取 origin，供同源中转页
   * （/link|/go|/jump|/redirect/<数字> 或 /jump?u=）判定用；正文里的已知短链
   * （t.cn / dwz.cn / 3.cn 等）由 inbound 层统一解析成官方落地页后再交给 provider。
   * 绝不从正文随机 URL 推导 origin，避免任意站外跳转被跟随。
   */
  sourceUrls?: readonly (string | null | undefined)[] | undefined;
  /**
   * 微博商城链接（shop.sc.weibo.com）三跳解析的 fetch 注入口（测试 stub 用）。
   * 缺省用全局 fetch；解析只服务京东转链（京东未配置时零请求零解析）。
   */
  weiboShop?:
    | {
        fetchNoRedirect?: WeiboShopFetchNoRedirect | undefined;
        fetchText?: WeiboShopFetchText | undefined;
      }
    | undefined;
  /**
   * 微博正文 permalink（weibo.com/<uid>/<bid> / m.weibo.cn/detail/<id>）解析的 fetch 注入口
   * （测试 stub 用）。只服务京东活动落地转链，正文无 permalink 时零请求。
   */
  weiboPost?:
    | {
        fetchNoRedirect?: WeiboShopFetchNoRedirect | undefined;
        fetchText?: WeiboShopFetchText | undefined;
        resolve?: WeiboPostResolve | undefined;
      }
    | undefined;
};

/** HTML 实体里最常见的 & 写法，锚点 href 必须解码后才能被 provider 正确解析 */
function decodeHref(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'");
}

/**
 * stripTags 之前从 <a href> 里捞绝对 http(s) 链接。
 *
 * /api/import 会先 stripTags 再落 content，RSS 的 content:encoded 也常被解析器拆成纯文本；
 * 锚文本「点此下单」不含 URL，href 一丢 provider 就无从转链。这里只做**转链输入**提取，
 * 不改 posts.content 的展示语义：相对链、#锚、javascript: 一律跳过，解码后交给白名单闸门。
 */
export function extractAnchorHrefs(html: string): string[] {
  if (typeof html !== "string" || !html || !html.includes("<a")) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of html.matchAll(re)) {
    const raw = decodeHref((match[1] ?? match[2] ?? match[3] ?? "").trim()).slice(0, 800);
    if (!/^https?:\/\//i.test(raw)) continue;
    const key = stripTrackingParams(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

/** u.jd.com 7 位以上 token 才交给 provider 跟随解析；3.cn / 其余上游链一律不硬转 */
function isProviderHandledShortLink(rawUrl: string, host: string): boolean {
  return (
    (host === "u.jd.com" || host.endsWith(".u.jd.com")) &&
    isJdShortLink(rawUrl) &&
    isAllowedUrl(rawUrl, [])
  );
}

/**
 * 正文之外的候选 URL 过滤：非白名单、聚合站详情页、上游归因链都不进转链输入。
 * 商品域直链与 u.jd.com 真短链保留（短链只交给 provider 解析，不当商品链硬转）。
 */
export function affiliateExtraUrls(
  urls: readonly (string | null | undefined)[] | undefined
): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of urls) {
    const raw = String(value ?? "")
      .trim()
      .slice(0, 800);
    if (!raw) continue;
    // 归一化判重：utm/spm 变体属于同一条商品，不能挤占 MAX_LINKS 名额
    const key = stripTrackingParams(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    let host: string;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      host = url.hostname.toLowerCase();
    } catch {
      continue;
    }
    if (!isAllowedUrl(raw, [])) continue;
    if (isUpstreamAffiliateLink(raw)) {
      // u.jd.com 真短链交给 provider 跟随；京粉 detail/<数字>.html 是 sceneId=1
      // 唯一可下发的联盟商品链接，必须放进转链输入（仍不作 target_url 展示）。
      if (!isProviderHandledShortLink(raw, host) && !isJingfenDetailUrl(raw)) continue;
    } else if (!isShopProductOrActivityPage(raw)) {
      // weibo / smzdm / cjx8 / news.ixbk.net 等来源页，以及 www.jd.com / www.vip.com
      // 等商店首页都不是商品/活动落地页
      continue;
    }
    out.push(raw);
  }
  return out;
}

/** 只从显式来源页取 origin，绝不从正文随机 URL 推导，避免任意站外跳转被跟随。 */
function sourceOrigins(urls: readonly (string | null | undefined)[] | undefined): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(urls)) return out;
  for (const value of urls) {
    try {
      const url = new URL(String(value ?? "").trim());
      if (url.protocol === "http:" || url.protocol === "https:") out.add(url.origin);
    } catch {
      /* 无效来源 URL 直接忽略 */
    }
  }
  return out;
}

/** 京东官方落地页判定之外，还要挡住上游归因链与聚合站 */
function isOfficialAffiliateLanding(raw: string): boolean {
  if (!isAllowedUrl(raw, [])) return false;
  // 京粉 detail/<数字>.html 是 sceneId=1 唯一可下发的联盟商品页，单独放行
  if (isJingfenDetailUrl(raw)) return true;
  // 京东风控页（cfe(.m).jd.com 或 path 含 risk_handler）不是商品落地页：
  // 它挂在 jd.com 后缀上会被 isShopHost 放行，这里显式挡掉，口径与 shortlink.ts 的
  // isJdLandingPage（path 含 risk_handler 直接 false）对齐；下游 extractJdMaterialId
  // 本就会拒绝 cfe，提前拦截可避免风控页被当成官方落地页收进转链候选。
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    url = null;
  }
  if (url) {
    const host = url.hostname.toLowerCase();
    if (/(^|\.)cfe(?:\.m)?\.jd\.com$/.test(host)) return false;
    if (url.pathname.toLowerCase().includes("risk_handler")) return false;
  }
  return isShopProductOrActivityPage(raw) && !isUpstreamAffiliateLink(raw);
}

/**
 * 该候选交给既有 provider 自行处理（不再由 inbound 层重复跟随）：
 * u.jd.com 真短链、item/pro.jd.com、jingfen detail、拼多多/淘系商品域。
 * 3.cn 明确返回 false：它不是 provider 可解析的形态，必须由 inbound 层跟随。
 */
function isProviderHandledUrl(raw: string): boolean {
  const host = safeHost(raw);
  if (!host) return false;
  if (host === "3.cn" || host.endsWith(".3.cn")) return false;
  if (!isShopHost(host)) return false;
  if (host === "u.jd.com" || host.endsWith(".u.jd.com")) return isJdShortLink(raw);
  return true;
}

/**
 * 上游正文 / 来源页里的任意短链（t.cn、dwz.cn、3.cn 等）与同源中转页 → 官方落地页。
 *
 * 候选 = 正文 URL 字面量（extractInboundUrls，扫描窗口 INBOUND_SCAN_LIMIT=64）∪ opts.extraUrls，正文在前。
 * 每条候选最多 1 次 resolver；有效解析/输出 ≤ AFFILIATE_MAX_LINKS，商店首页等被排除项
 * 计入跳过不占预算，总 resolver 调用另有 AFFILIATE_MAX_LINKS * 2 硬上限防请求风暴：
 * 1. 无网络优先：已知短链 / 同源中转页先 `embeddedTargetOf` 解包 `?url=`，
 *    目标直接过 `isOfficialAffiliateLanding` 就收集，不发请求；
 * 2. 否则仅对「已知短链域或同源中转页」发起跟随（1200ms 超时），分批并发、保序收集，
 *    单条失败只丢自己；
 * 3. 解析结果必须落在官方落地页白名单且具商品/活动页形态（京东 item/pro/活动页、京粉 detail、
 *    淘系/拼多多商品页），商店首页/纯域根（www.jd.com、www.vip.com 等）与上游归因链
 *    （u.jd.com / 3.cn / tb.cn / s.click / uland / p.pinduoduo）一律丢弃——
 *    佣金必须归我方，绝不把上游联盟链当转链输入。被排除的商店首页计入「跳过」，
 *    不消耗 AFFILIATE_MAX_LINKS 解析/候选预算，避免 8 条首页把第 9 条真实落地页挤出。
 */
async function resolveInboundCandidates(
  body: string,
  extraUrls: readonly (string | null | undefined)[] | undefined,
  origins: Set<string>,
  resolve: ResolveShortLink
): Promise<string[]> {
  const candidates: string[] = [];
  const seenCandidate = new Set<string>();
  const pushCandidate = (value: string) => {
    const raw = value.trim().slice(0, 800);
    if (!raw) return;
    const key = stripTrackingParams(raw);
    if (seenCandidate.has(key)) return;
    seenCandidate.add(key);
    candidates.push(raw);
  };
  for (const url of extractInboundUrls(body, INBOUND_SCAN_LIMIT)) pushCandidate(url);
  if (Array.isArray(extraUrls)) {
    for (const value of extraUrls) pushCandidate(String(value ?? ""));
  }

  type ResolveOutcome = { finalUrl: string | null; skipped: boolean };
  // 分批并发：单批最多占满有效预算，跳过商店首页后释放名额继续解析后继候选；
  // 同时保留 resolver 总调用硬上限，防止单帖大量无效短链造成请求风暴。
  const MAX_RESOLVER_ATTEMPTS = AFFILIATE_MAX_LINKS * 2;
  const settled: (string | null)[] = new Array(candidates.length).fill(null);
  const toResolve: { index: number; raw: string }[] = [];
  for (let index = 0; index < candidates.length; index++) {
    const raw = candidates[index];
    if (!raw) continue;
    const controlled = isKnownShortenerUrl(raw) || isSourceRedirectUrl(raw, origins);
    if (!controlled) continue;
    // 无网络解包：wrapper 的 ?url= 已是官方落地页时直接收集
    const embedded = embeddedTargetOf(raw);
    if (embedded && isOfficialAffiliateLanding(embedded)) {
      settled[index] = embedded;
      continue;
    }
    if (isProviderHandledUrl(raw)) continue;
    toResolve.push({ index, raw });
  }

  let resolveCalls = 0;
  let attempts = 0;
  for (let start = 0; start < toResolve.length;) {
    const slot = Math.min(
      AFFILIATE_MAX_LINKS - resolveCalls,
      MAX_RESOLVER_ATTEMPTS - attempts,
      toResolve.length - start
    );
    if (slot <= 0) break;
    const batch = toResolve.slice(start, start + slot);
    start += batch.length;
    attempts += batch.length;
    const outcomes = await Promise.all(
      batch.map(async ({ raw }): Promise<ResolveOutcome> => {
        try {
          const resolved = await resolve(raw, AbortSignal.timeout(1_200));
          const finalUrl = String(resolved?.finalUrl ?? "").trim();
          if (finalUrl && isOfficialAffiliateLanding(finalUrl)) {
            return { finalUrl, skipped: false };
          }
          // 落在 shop 白名单域却不是商品/活动页（商店首页/纯域根、风控页、上游归因链）：
          // 计入跳过，不消耗解析/候选预算
          return {
            finalUrl: null,
            skipped: Boolean(finalUrl) && isShopHost(safeHost(finalUrl)),
          };
        } catch {
          return { finalUrl: null, skipped: false };
        }
      })
    );
    let skipped = 0;
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      if (!item) continue;
      settled[item.index] = outcomes[i]?.finalUrl ?? null;
      if (outcomes[i]?.skipped) skipped++;
    }
    resolveCalls += batch.length - skipped;
  }

  const out: string[] = [];
  const seenOut = new Set<string>();
  for (const finalUrl of settled) {
    if (out.length >= AFFILIATE_MAX_LINKS) break;
    if (!finalUrl) continue;
    // 归一化判重：utm/spm 差异不能产生两行转链输入
    const key = stripTrackingParams(finalUrl);
    if (seenOut.has(key)) continue;
    seenOut.add(key);
    out.push(finalUrl);
  }
  return out;
}

/**
 * 微博商城链接（shop.sc.weibo.com/h5/goods/index?iid=...）→ 京东落地页（2026-12-31）。
 *
 * 正文里的微博商城链接没有佣金，唯一无登录解析路径是蜘蛛 UA 三跳
 * （商品页 302 → 博主 union-click jdc → jda → 京东落地，见 src/lib/weibo-shop.ts）。
 * 解析出的京东落地页交给既有京东转链路径（与 u.jd.com 解析后转链同一路径）生成我方
 * 佣金链；落库 raw_url 用**微博商城原链**，union-click / jda 中间链绝不落库。
 *
 * 预算口径：只在京东 provider 已配置时解析（微博商城只落京东）；单条走 resolveWeiboShopLink
 * 内置的单跳 3s / 总 10s 预算，整体再受整轮 budgetMs 信号约束；条数 ≤ AFFILIATE_MAX_LINKS。
 * 解析失败维持现状：不转、不阻断采集，也不产生任何落库行。
 */
async function resolveWeiboShopCandidates(
  body: string,
  deadline: number,
  deps: NonNullable<AffiliateDeps["weiboShop"]> | undefined
): Promise<Map<string, string>> {
  const out = new Map<string, string>(); // 京东落地 URL -> 微博商城原链
  if (Date.now() >= deadline) return out;
  const seenRaw = new Set<string>();
  let attempts = 0;
  for (const raw of extractInboundUrls(body, INBOUND_SCAN_LIMIT)) {
    if (attempts >= AFFILIATE_MAX_LINKS) break;
    const rawKey = stripTrackingParams(raw);
    if (!isWeiboShopUrl(raw) || seenRaw.has(rawKey)) continue;
    seenRaw.add(rawKey);
    attempts += 1;
    let resolved: Awaited<ReturnType<typeof resolveWeiboShopLink>>;
    try {
      resolved = await resolveWeiboShopLink(raw, {
        ...(deps?.fetchNoRedirect ? { fetchNoRedirect: deps.fetchNoRedirect } : {}),
        ...(deps?.fetchText ? { fetchText: deps.fetchText } : {}),
        // 整轮预算信号：与单跳 3s 超时取更早到期者，新增解析计入既有预算
        signal: AbortSignal.timeout(Math.max(50, deadline - Date.now())),
      });
    } catch {
      continue;
    }
    // 与 jd-union-pure.ts / extractJdMaterialId 口径对齐：jd-other 及
    // item.m.jd.com/product/<数字> 等解不出可转物料 ID 的落地页直接拒收，不白耗网关请求
    if (!resolved.ok || resolved.kind === "jd-other" || !extractJdMaterialId(resolved.landing)) {
      continue;
    }
    const key = stripTrackingParams(resolved.landing);
    if (!key || [...out.keys()].some((landing) => stripTrackingParams(landing) === key)) continue;
    out.set(resolved.landing, raw);
  }
  return out;
}

function toLinks(provider: AffiliateProvider, results: ConvertResult[]): AffiliateLink[] {
  const out: AffiliateLink[] = [];
  for (const result of results) {
    // convertJdShortLinks 在禁用时会返回 rawUrl 为空的占位结果，这里统一丢掉
    if (!result.rawUrl) continue;
    out.push({
      provider,
      rawUrl: result.rawUrl,
      status: result.status,
      ...(result.targetUrl ? { targetUrl: result.targetUrl } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      label: LABELS[provider],
    });
  }
  return out;
}

/** 预算用尽的 transport：直接返回 status 0，让各 provider 走既有的 failed 分支 */
function boundedTransport(deadline: number, transport: Transport): Transport {
  return async (req) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: 0, text: "" };
    // 单请求 timeout 与整轮预算取更早到期者，不能被 8s 预算吞掉
    return transport({
      ...req,
      signal: combineAbortSignals(req.signal, AbortSignal.timeout(Math.max(300, remaining))),
    });
  };
}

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

/** 预算用尽的短链解析：不再发起新请求；候选级 signal 与整轮预算取更早到期者 */
function boundedResolve(deadline: number, resolve: ResolveShortLink): ResolveShortLink {
  return async (url, signal) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const budgetSignal = AbortSignal.timeout(Math.max(300, remaining));
    // 候选级 1200ms 不能被整轮 8s 预算吞掉：任一先到期就放弃等待 resolver。
    const effective = signal ? combineAbortSignals(signal, budgetSignal) : budgetSignal;
    return resolve(url, effective);
  };
}

/** 预算用尽的淘宝短链中间页抓取：与 transport / resolver 共享同一轮 8s 预算 */
function boundedTbFetchHtml(deadline: number, fetcher: TbPageFetcher): TbPageFetcher {
  return async (url, signal) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const budgetSignal = AbortSignal.timeout(Math.max(300, remaining));
    const effective = signal ? combineAbortSignals(signal, budgetSignal) : budgetSignal;
    return fetcher(url, effective);
  };
}

/** 单路失败不影响其它路：collect 而不是 Promise.all 裸跑 */
function guarded(task: Promise<AffiliateLink[]>): Promise<AffiliateLink[]> {
  return task.catch(() => [] as AffiliateLink[]);
}

/**
 * 把所有能转的平台都跑一遍。任何平台未配置就完全跳过（零网络请求）。
 * 调用方只需处理 status === "converted" 的结果。
 */
export async function convertAffiliateLinks(
  content: string,
  opts: { postId?: number | null | undefined } & AffiliateDeps = {}
): Promise<AffiliateLink[]> {
  // 正文可能只有锚文本（「点此下单」），商品 URL 全在 extraUrls 里；不能因为正文为空就早退。
  const body = typeof content === "string" ? content : "";
  // 配置读取也不能让整轮 reject：沿用「单路异常只丢自己」的既有契约。
  let jdConfig: JdUnionConfig | null = null;
  try {
    jdConfig = opts.jd?.config !== undefined ? opts.jd.config : readJdUnionConfig();
  } catch {
    jdConfig = null;
  }
  // 配置只在顶层读一次：三个 provider 任务复用同一份，不再各自重复读 env。
  let pddConfig: PddUnionConfig | null = null;
  try {
    pddConfig = opts.pdd?.config !== undefined ? opts.pdd.config : readPddUnionConfig();
  } catch {
    pddConfig = null;
  }
  let tbConfig: TbUnionConfig | null = null;
  try {
    tbConfig = opts.tb?.config !== undefined ? opts.tb.config : readTbUnionConfig();
  } catch {
    tbConfig = null;
  }
  const anyProvider = Boolean(jdConfig || pddConfig || tbConfig);
  let extras: string[] = [];
  try {
    extras = affiliateExtraUrls(opts.extraUrls);
  } catch {
    extras = [];
  }

  const subUnionId =
    opts.subUnionId !== undefined
      ? opts.subUnionId
      : opts.postId
        ? `post_${opts.postId}`
        : undefined;

  const budgetMs = Math.max(50, opts.budgetMs ?? DEFAULT_BUDGET_MS);
  const deadline = Date.now() + budgetMs;
  const transport = boundedTransport(deadline, opts.transport ?? createFetchTransport());
  const resolve = boundedResolve(deadline, opts.resolveShortLink ?? resolveShortLink);

  // 上游任意短链 / 同源中转页 → 官方落地页。只在任一 provider 已配置时执行：
  // 三家都未配置时保持零请求（既不解析短链，也不跟随中转页）。
  let resolvedInbound: string[] = [];
  if (anyProvider) {
    try {
      resolvedInbound = await resolveInboundCandidates(
        body,
        opts.extraUrls,
        sourceOrigins(opts.sourceUrls ?? opts.extraUrls),
        resolve
      );
    } catch {
      resolvedInbound = [];
    }
  }
  // 微博商城链接 → 京东落地页：只在京东已配置时解析（只服务京东转链），计入整轮预算。
  let weiboLandings = new Map<string, string>(); // 京东落地 URL -> 微博原链（商城链 / 正文 permalink）
  if (jdConfig) {
    try {
      weiboLandings = await resolveWeiboShopCandidates(body, deadline, opts.weiboShop);
    } catch {
      weiboLandings = new Map();
    }
    try {
      const postLinks = extractWeiboPostLinks(body);
      if (postLinks.length) {
        const postLandings = await resolveWeiboPostCandidates(postLinks, {
          deadline,
          ...(opts.weiboPost ?? {}),
          signal: AbortSignal.timeout(Math.max(50, deadline - Date.now())),
        });
        for (const [landing, permalink] of postLandings.landings) {
          // 与微博商城链落同一归一化 landing 时保留先到的商城映射，避免同键两行互相覆盖
          const key = stripTrackingParams(landing);
          if (!key) continue;
          let exists = false;
          for (const existing of weiboLandings.keys()) {
            if (stripTrackingParams(existing) === key) {
              exists = true;
              break;
            }
          }
          if (exists) continue;
          weiboLandings.set(landing, permalink);
        }
      }
    } catch {
      // 正文 permalink 解析失败不影响既有微博商城链与其余 provider
    }
  }
  // landingKey(归一化) -> 微博商城原链：京东转链结果按它把 raw_url 重映射成微博原链
  // 同一归一化键只保留第一条映射，避免后写的 permalink 静默覆盖微博商城原链
  const weiboLandingByLandingKey = new Map<string, string>();
  for (const landing of weiboLandings.keys()) {
    const key = stripTrackingParams(landing);
    if (key && !weiboLandingByLandingKey.has(key)) {
      weiboLandingByLandingKey.set(key, weiboLandings.get(landing)!);
    }
  }

  const candidates: string[] = [];
  // extras 自身与其后追加的候选都按 stripTrackingParams 归一化判重：
  // utm/spm 差异不能把同一商品拆成两行并挤占 MAX_LINKS 名额。
  const seenCandidate = new Set<string>();
  for (const url of extras) {
    const key = stripTrackingParams(url);
    if (!key || seenCandidate.has(key)) continue;
    seenCandidate.add(key);
    candidates.push(url);
  }
  for (const url of resolvedInbound) {
    const key = stripTrackingParams(url);
    if (seenCandidate.has(key)) continue;
    seenCandidate.add(key);
    candidates.push(url);
  }
  // 微博商城解析出的京东落地页追加进转链输入；同落地页已在候选里时不重复加
  //（此时既有转链结果会在京东任务里按 landingKey 重映射成微博商城原链 raw_url）。
  for (const landing of weiboLandings.keys()) {
    const key = stripTrackingParams(landing);
    if (!key || seenCandidate.has(key)) continue;
    seenCandidate.add(key);
    candidates.push(landing);
  }
  if (!body && !candidates.length) return [];
  // 追加在正文之后：保持正文里原有链接的先后（pickShopLink 与按钮选择完全不受影响）。
  const input = candidates.length ? `${body}\n${candidates.join("\n")}` : body;

  const tasks: Promise<AffiliateLink[]>[] = [];

  // 京东
  tasks.push(
    (async () => {
      if (!jdConfig) return [];
      const results = await convertJdShortLinks(input, {
        ...opts.jd,
        config: jdConfig,
        transport: opts.jd?.transport ? boundedTransport(deadline, opts.jd.transport) : transport,
        resolveShortLink: opts.jd?.resolveShortLink
          ? boundedResolve(deadline, opts.jd.resolveShortLink)
          : resolve,
        ...(subUnionId !== undefined ? { subUnionId } : {}),
      });
      // 微博商城链接：京东落地页转链成功后，raw_url 重映射回微博商城原链落库；
      // union-click / jda 中间链绝不落库（它们只存在于 weibo-shop.ts 的解析过程里）。
      const remapped = weiboLandingByLandingKey.size
        ? results.map((result) => {
            if (!result.rawUrl) return result;
            const weiboRaw = weiboLandingByLandingKey.get(stripTrackingParams(result.rawUrl));
            return weiboRaw ? { ...result, rawUrl: weiboRaw } : result;
          })
        : results;
      return toLinks("jd", remapped);
    })()
  );

  // 拼多多
  tasks.push(
    (async () => {
      if (!pddConfig) return [];
      const results = await convertPddLinks(input, {
        ...opts.pdd,
        config: pddConfig,
        transport: opts.pdd?.transport ? boundedTransport(deadline, opts.pdd.transport) : transport,
        resolveShortLink: opts.pdd?.resolveShortLink
          ? boundedResolve(deadline, opts.pdd.resolveShortLink)
          : resolve,
        ...(subUnionId !== undefined ? { subUnionId } : {}),
      });
      return toLinks("pdd", results);
    })()
  );

  // 淘宝
  tasks.push(
    (async () => {
      if (!tbConfig) return [];
      const results = await convertTbLinks(input, {
        ...opts.tb,
        config: tbConfig,
        transport: opts.tb?.transport ? boundedTransport(deadline, opts.tb.transport) : transport,
        resolveShortLink: opts.tb?.resolveShortLink
          ? boundedResolve(deadline, opts.tb.resolveShortLink)
          : resolve,
        fetchHtml: boundedTbFetchHtml(deadline, opts.tb?.fetchHtml ?? defaultTbPageFetcher),
        ...(subUnionId !== undefined ? { subUnionId } : {}),
      });
      return toLinks("tb", results);
    })()
  );

  const settled = await Promise.all(tasks.map(guarded));
  return settled.flat();
}
