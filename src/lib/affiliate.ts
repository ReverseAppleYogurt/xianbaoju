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
import { createFetchTransport, convertJdShortLinks, readJdUnionConfig } from "./jd-union.ts";
import type { ConvertResult, Deps as JdDeps, ResolveShortLink, Transport } from "./jd-union.ts";
import { convertPddLinks, readPddUnionConfig } from "./pdd-union.ts";
import type { PddDeps } from "./pdd-union.ts";
import { convertTbLinks, readTbUnionConfig } from "./tb-union.ts";
import type { TbDeps } from "./tb-union.ts";
import { resolveShortLink } from "./shortlink.ts";

export type AffiliateProvider = "jd" | "pdd" | "tb";

export type AffiliateLink = {
  provider: AffiliateProvider;
  rawUrl: string;
  status: ConvertResult["status"];
  targetUrl?: string;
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
};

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
  if (typeof content !== "string" || !content) return [];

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
      const results = await convertJdShortLinks(content, {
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
      const results = await convertPddLinks(content, {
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
      const results = await convertTbLinks(content, {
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
