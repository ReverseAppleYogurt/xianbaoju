/**
 * 评论链接落库与转链（评论专用的独立存储，不触碰 post_links）。
 *
 * 两阶段：
 * 1. storeCommentLinkCandidates() 先把评论里的原始 URL 按 slot 写入 comment_links（幂等）；
 * 2. convertPendingCommentLinks() 把该帖（或指定评论）尚未转链的行合并成一次
 *    convertAffiliateLinks 调用（显式单帖预算），仅把过白名单的 converted 结果写回
 *    target_url/provider/label；未配置平台时零请求，失败只降级。
 *
 * 为什么独立于 affiliate-store.ts：post_links 是「帖子主 CTA 按钮区」，写入会改变
 * posts.monetizable 并影响详情页按钮排序；评论链接必须与之隔离，只在评论正文内展示。
 */
import { all, runWithChanges } from "./db";
import { isAllowedUrl } from "./allowlist.ts";
import { stripTrackingParams } from "./jd-union.ts";
import type { ResolveShortLink } from "./jd-union.ts";
import { convertAffiliateLinks } from "./affiliate.ts";
import { embeddedTargetOf } from "./inbound-links.ts";
import { resolveShortLink } from "./shortlink.ts";
import { MAX_COMMENT_LINKS, trimCommentUrl } from "./comment-links.ts";
import type { CommentLink } from "./types";

/** 单帖评论链接转链预算：比正文入库 5s 更短，避免评论拖慢入库/评论提交 */
export const COMMENT_AFFILIATE_BUDGET_MS = 3_000;

/** 评论路径禁用微博正文 permalink 解析的空依赖桩（零 SSR 请求，供入库与回填共用） */
export const COMMENT_DISABLED_WEIBO_POST = {
  fetchText: async () => ({ status: 0, text: "" }),
  fetchNoRedirect: async () => ({ status: 0 }),
  resolve: async () => null,
};

const MAX_URL_LEN = 2048;

type PendingRow = {
  id: number;
  comment_id: number;
  slot: number;
  raw_url: string;
};

function normalizeKey(raw: string): string {
  return stripTrackingParams(raw) || raw;
}

/**
 * 落地页归一：短链 302 常落到 http://item.jd.com/...，而 provider 解析输入时会把
 * 官方直链归一成 https:// 后以落地页作为 rawUrl 返回。构建与查找映射表两侧必须做同一
 * 归一，否则同帖多条短链会因协议差全部落空；仅规范 http/https、80 端口与 host 大小写，
 * 查询参数保持原样，避免不同 query 的落地页被误判为同一歧义。
 */
function normalizeLandingKey(raw: string): string {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned) return "";
  let normalized = cleaned;
  try {
    const url = new URL(cleaned);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.protocol = "https:";
      if (url.port === "80") url.port = "";
      url.hostname = url.hostname.toLowerCase();
      normalized = url.toString();
    }
  } catch {
    /* 非 URL 输入沿用通用归一 */
  }
  return normalizeKey(normalized);
}

/**
 * 写入评论链接候选行（raw_url 按 slot 保存，转链字段暂为空串）。
 * 幂等：同 (comment_id, slot) 已存在则跳过，不覆盖已有转链结果。
 */
export async function storeCommentLinkCandidates(
  commentId: number,
  postId: number,
  urls: readonly string[]
): Promise<number> {
  if (!Number.isSafeInteger(commentId) || commentId <= 0) return 0;
  if (!Number.isSafeInteger(postId) || postId <= 0) return 0;
  if (!Array.isArray(urls) || !urls.length) return 0;
  let written = 0;
  const limit = Math.min(urls.length, MAX_COMMENT_LINKS);
  for (let slot = 0; slot < limit; slot++) {
    const raw = trimCommentUrl(String(urls[slot] ?? "")).slice(0, MAX_URL_LEN);
    if (!raw) continue;
    try {
      const changes = await runWithChanges(
        `INSERT OR IGNORE INTO comment_links (comment_id, post_id, slot, raw_url, target_url, provider, label)
         VALUES (?, ?, ?, ?, '', '', '')`,
        [commentId, postId, slot, raw]
      );
      if (changes > 0) written += 1;
    } catch {
      /* 单条候选写失败只丢这一条，不阻断评论落库 */
    }
  }
  return written;
}

/**
 * 把尚未转链（provider = ''）的评论链接合并成一次转链并回写。
 * 传 commentIds 时只处理这些评论（站内评论刚写入时用）；不传则处理整帖。
 * 返回成功回写的行数；任何异常都降级为 0。
 */
export async function convertPendingCommentLinks(opts: {
  postId: number;
  commentIds?: readonly number[];
  budgetMs?: number;
  /** 仅测试注入：默认走真实 convertAffiliateLinks */
  convert?: typeof convertAffiliateLinks;
  /** 仅测试注入：默认走真实 resolveShortLink（与 convertAffiliateLinks 默认同源） */
  resolveShortLink?: ResolveShortLink;
}): Promise<number> {
  const postId = Number(opts.postId);
  if (!Number.isSafeInteger(postId) || postId <= 0) return 0;
  const commentIds = (opts.commentIds ?? [])
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .slice(0, 200);

  let rows: PendingRow[];
  try {
    rows = commentIds.length
      ? await all<PendingRow>(
          `SELECT id, comment_id, slot, raw_url FROM comment_links
            WHERE post_id = ? AND provider = '' AND raw_url <> ''
              AND comment_id IN (${commentIds.map(() => "?").join(",")})
            ORDER BY comment_id ASC, slot ASC`,
          [postId, ...commentIds]
        )
      : await all<PendingRow>(
          `SELECT id, comment_id, slot, raw_url FROM comment_links
            WHERE post_id = ? AND provider = '' AND raw_url <> ''
            ORDER BY comment_id ASC, slot ASC`,
          [postId]
        );
  } catch {
    return 0;
  }
  if (!rows.length) return 0;

  // 输入按 stripTrackingParams 归一化去重；同一原始链接出现在多个评论/槽位时共用结果。
  const byKey = new Map<string, PendingRow[]>();
  const keyToRaw = new Map<string, string>();
  const bodyParts: string[] = [];
  for (const row of rows) {
    const raw = String(row.raw_url ?? "").trim();
    if (!raw) continue;
    const key = normalizeKey(raw);
    const list = byKey.get(key);
    if (list) {
      list.push(row);
      continue;
    }
    byKey.set(key, [row]);
    keyToRaw.set(key, raw);
    bodyParts.push(raw);
  }
  if (!bodyParts.length) return 0;

  // convertAffiliateLinks 会把 t.cn / 3.cn 等短链与 ?url= 中转页先解析成官方落地页
  // 再交给 provider，结果的 rawUrl 因此是落地页而非原短链。多候选时仅靠 rawUrl 反查
  // byKey 会全部落空；这里在 resolver 上记录「落地页 → 原始输入 key」的唯一映射，
  // 只在映射无歧义时归位，绝不把 A 行的推广链写到 B 行。
  const landingToKey = new Map<string, string>();
  const ambiguousLandings = new Set<string>();
  // 中间链/落地 → 原评论 key：?url= 解包出的内层短链再由 trackedResolve 解析时，
  // 需要沿别名归位到最初评论 key；任意别名歧义即删除映射，绝不串写。
  const aliasToOrigin = new Map<string, string>();
  for (const key of byKey.keys()) aliasToOrigin.set(normalizeLandingKey(key), key);
  const recordLanding = (inputKey: string, landingUrl: string | null) => {
    const normalizedInput = normalizeLandingKey(inputKey);
    const originKey = aliasToOrigin.get(normalizedInput) ?? normalizedInput;
    const landingKey = normalizeLandingKey(landingUrl ?? "");
    if (!landingKey || landingKey === originKey) return;
    const prev = landingToKey.get(landingKey);
    const prevOrigin = aliasToOrigin.get(landingKey);
    if ((prev && prev !== originKey) || (prevOrigin && prevOrigin !== originKey)) {
      ambiguousLandings.add(landingKey);
      landingToKey.delete(landingKey);
      aliasToOrigin.delete(landingKey);
      return;
    }
    if (ambiguousLandings.has(landingKey)) return;
    landingToKey.set(landingKey, originKey);
    aliasToOrigin.set(landingKey, originKey);
  };
  for (const [key, raw] of keyToRaw) recordLanding(key, embeddedTargetOf(raw));

  const resolve = opts.resolveShortLink ?? resolveShortLink;
  const trackedResolve: ResolveShortLink = async (rawUrl, signal) => {
    const resolved = await resolve(rawUrl, signal);
    const finalUrl = String(resolved?.finalUrl ?? "").trim();
    if (finalUrl) recordLanding(rawUrl, finalUrl);
    return resolved;
  };

  let results;
  try {
    results = await (opts.convert ?? convertAffiliateLinks)(bodyParts.join("\n"), {
      postId,
      budgetMs: opts.budgetMs ?? COMMENT_AFFILIATE_BUDGET_MS,
      resolveShortLink: trackedResolve,
      // ?url= 中转页不在 sourceUrls 推导的 origins 内，resolveInboundCandidates 会过滤掉它；
      // 仅把 embeddedTargetOf 解包出的内层目标交给 affiliateExtraUrls 白名单筛后再转链。
      extraUrls: [...keyToRaw.values()].map(embeddedTargetOf).filter(Boolean),
      // 评论路径保持「评论不动」：禁用微博正文 permalink 解析（weibo.com/<uid>/<bid> 与
      // m.weibo.cn/detail/<id>），零 SSR 请求、零推广行写入；tb/jd/pdd 商品链转链不受影响。
      // resolveWeiboPostCandidates 对 undefined deps 会回退默认网络实现，故显式注入空桩。
      weiboPost: {
        fetchText: async () => ({ status: 0, text: "" }),
        fetchNoRedirect: async () => ({ status: 0 }),
        resolve: async () => null,
      },
    });
  } catch {
    return 0;
  }

  const singleGroupKey = byKey.size === 1 ? [...byKey.keys()][0] : "";
  let converted = 0;
  for (const result of results) {
    if (result.status !== "converted" || !result.targetUrl) continue;
    if (!isAllowedUrl(result.targetUrl, [])) continue;
    const rawUrl = String(result.rawUrl ?? "");
    const rawKey = normalizeLandingKey(rawUrl);
    const originalKey = normalizeKey(rawUrl);
    // 优先按解析映射归位；未命中映射时才按原输入精确匹配。歧义落地页不猜组，
    // 单一候选组时沿用既有安全回落。
    const mappedKey = rawKey ? landingToKey.get(rawKey) : undefined;
    const key =
      mappedKey ?? (byKey.has(originalKey) ? originalKey : byKey.has(rawKey) ? rawKey : "");
    const targets = byKey.get(key || singleGroupKey);
    if (!targets?.length) continue;
    for (const row of targets) {
      try {
        const changes = await runWithChanges(
          `UPDATE comment_links SET target_url = ?, label = ?, provider = ?
            WHERE id = ? AND provider = ''`,
          [result.targetUrl, result.label, result.provider, row.id]
        );
        if (changes > 0) converted += 1;
      } catch {
        /* 单行写失败只丢这一条 */
      }
    }
  }
  return converted;
}

/** 一次完成：写入候选 + 立即转链（站内评论提交 / 单条评论补链） */
export async function convertAndStoreCommentLinks(opts: {
  commentId: number;
  postId: number;
  urls: readonly string[];
  budgetMs?: number;
}): Promise<number> {
  try {
    await storeCommentLinkCandidates(opts.commentId, opts.postId, opts.urls);
    return await convertPendingCommentLinks({
      postId: opts.postId,
      commentIds: [opts.commentId],
      budgetMs: opts.budgetMs ?? COMMENT_AFFILIATE_BUDGET_MS,
    });
  } catch {
    return 0;
  }
}

/** 读取一批评论的链接，按 comment_id 分组（每组按 slot 升序） */
export async function getCommentLinksByCommentIds(
  commentIds: readonly number[]
): Promise<Map<number, CommentLink[]>> {
  const ids = commentIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  const out = new Map<number, CommentLink[]>();
  if (!ids.length) return out;
  try {
    const rows = await all<CommentLink>(
      `SELECT id, comment_id, post_id, slot, raw_url, target_url, provider, label
         FROM comment_links
        WHERE comment_id IN (${ids.map(() => "?").join(",")})
        ORDER BY comment_id ASC, slot ASC, id ASC`,
      ids
    );
    for (const row of rows) {
      const commentId = Number(row.comment_id);
      const list = out.get(commentId) ?? [];
      list.push({
        id: Number(row.id),
        comment_id: commentId,
        post_id: Number(row.post_id),
        slot: Number(row.slot),
        raw_url: String(row.raw_url ?? ""),
        target_url: String(row.target_url ?? ""),
        provider: String(row.provider ?? ""),
        label: String(row.label ?? ""),
      });
      out.set(commentId, list);
    }
  } catch {
    /* 老库尚无 comment_links 表：评论按无链接渲染 */
  }
  return out;
}
