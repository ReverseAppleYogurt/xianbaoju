/**
 * 联盟转链统一入口：京东 / 拼多多 / 淘宝三条线按同一契约产出结果。
 *
 * 设计要点：
 * 1. 未配置的平台**零请求**：先看 config，null 直接返回空数组，不解析短链、不发 API。
 * 2. 三条线互相独立并行，且**各自兜住异常**：任一平台炸掉只丢自己那一路，不影响另外两路，
 *    也不会让调用方（入库主流程）拿到 rejected promise。
 * 3. 整轮共享一个预算（默认 8s）：超预算后新的网络调用直接失败，避免一帖 8 条短链把
 *    ingestBatch / /api/import 拖到分钟级。
 * 4. 只有 status === "converted" 且 targetUrl 存在的结果，调用方才允许写 post_links。
 * 5. 归因位统一为 `post_<id>`：京东 subUnionId、拼多多 custom_parameters、淘宝 relation_id，
 *    后台对账时可以反查是哪条帖子带来的成交。
 */
import {
  createFetchTransport,
  convertJdShortLinks,
  isJdShortLink,
  readJdUnionConfig,
} from "./jd-union.ts";
import type { ConvertResult, Deps as JdDeps, ResolveShortLink, Transport } from "./jd-union.ts";
import { convertPddLinks, readPddUnionConfig } from "./pdd-union.ts";
import type { PddDeps } from "./pdd-union.ts";
import { convertTbLinks, readTbUnionConfig } from "./tb-union.ts";
import type { TbDeps } from "./tb-union.ts";
import { resolveShortLink } from "./shortlink.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { isShopHost, isUpstreamAffiliateLink } from "./shop-link.ts";

export type AffiliateProvider = "jd" | "pdd" | "tb";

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
    if (!/^https?:\/\//i.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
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
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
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
      if (!isProviderHandledShortLink(raw, host)) continue;
    } else if (!isShopHost(host)) {
      // weibo / smzdm / cjx8 / news.ixbk.net 等来源页不是商品落地页
      continue;
    }
    out.push(raw);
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
    return transport({ ...req, signal: AbortSignal.timeout(Math.max(300, remaining)) });
  };
}

/** 预算用尽的短链解析：不再发起新请求 */
function boundedResolve(deadline: number, resolve: ResolveShortLink): ResolveShortLink {
  // 只保留到期的剩余预算：调用方传进来的 signal 本身就是同一条预算链
  return async (url) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    return resolve(url, AbortSignal.timeout(Math.max(300, remaining)));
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
  let extras: string[] = [];
  try {
    extras = affiliateExtraUrls(opts.extraUrls);
  } catch {
    extras = [];
  }
  if (!body && !extras.length) return [];
  // 追加在正文之后：保持正文里原有链接的先后（pickShopLink 与按钮选择完全不受影响）。
  const input = extras.length ? `${body}\n${extras.join("\n")}` : body;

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

  const tasks: Promise<AffiliateLink[]>[] = [];

  // 京东
  tasks.push(
    (async () => {
      const config = opts.jd?.config !== undefined ? opts.jd.config : readJdUnionConfig();
      if (!config) return [];
      const results = await convertJdShortLinks(input, {
        ...opts.jd,
        config,
        transport: opts.jd?.transport ? boundedTransport(deadline, opts.jd.transport) : transport,
        resolveShortLink: opts.jd?.resolveShortLink
          ? boundedResolve(deadline, opts.jd.resolveShortLink)
          : resolve,
        ...(subUnionId !== undefined ? { subUnionId } : {}),
      });
      return toLinks("jd", results);
    })()
  );

  // 拼多多
  tasks.push(
    (async () => {
      const config = opts.pdd?.config !== undefined ? opts.pdd.config : readPddUnionConfig();
      if (!config) return [];
      const results = await convertPddLinks(input, {
        ...opts.pdd,
        config,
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
      const config = opts.tb?.config !== undefined ? opts.tb.config : readTbUnionConfig();
      if (!config) return [];
      const results = await convertTbLinks(input, {
        ...opts.tb,
        config,
        transport: opts.tb?.transport ? boundedTransport(deadline, opts.tb.transport) : transport,
        resolveShortLink: opts.tb?.resolveShortLink
          ? boundedResolve(deadline, opts.tb.resolveShortLink)
          : resolve,
        ...(subUnionId !== undefined ? { subUnionId } : {}),
      });
      return toLinks("tb", results);
    })()
  );

  const settled = await Promise.all(tasks.map(guarded));
  return settled.flat();
}
