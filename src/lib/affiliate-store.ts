/**
 * 转链结果落库的唯一实现（采集 / 正文回填 / 后台建帖共用）。
 *
 * 为什么不放进 affiliate.ts：那个模块是纯转链入口，很多单测直接 import 它、不走测试用的
 * .ts 解析钩子。一旦在里面 import db.ts（db 及其依赖大量使用无扩展名相对导入），
 * 纯单测进程会直接 ERR_MODULE_NOT_FOUND。写库能力单独成文件，调用方才是命中真实入库链路的
 * ingest / detail-backfill / queries，它们的测试本来就有 loader。
 */
import { all, insert, run, transaction } from "./db";
import { isAllowedUrl } from "./allowlist.ts";
import { stripTrackingParams } from "./jd-union.ts";
import { convertAffiliateLinks } from "./affiliate.ts";
import type { AffiliateDeps, AffiliateLink } from "./affiliate.ts";
import { autolinkPdd, isProductDomainRawUrl } from "./autolink.ts";
import type { PddDeps } from "./pdd-union.ts";

/** 采集/回填/后台建帖共用的单帖预算：不因为覆盖更多入口而放宽 */
export const INGEST_AFFILIATE_BUDGET_MS = 5_000;

/** 从 db.ts 的 transaction 回调参数推导最小事务句柄，避免反向导入 sql.js 类型 */
type TxDb = Parameters<Parameters<typeof transaction>[0]>[0];
export type StoreTransaction = <T>(fn: (db: TxDb) => T) => Promise<T> | T;
type StoreTx = StoreTransaction;
type LinkRow = { id: number; raw_url: string; provider: string };
type EligibleLink = { key: string; link: AffiliateLink; targetUrl: string };

/** 写库前先筛出真正可写的结果：没有合格结果时连 SELECT 都不发 */
function eligibleLinks(links: readonly AffiliateLink[]): EligibleLink[] {
  const out: EligibleLink[] = [];
  for (const link of links) {
    if (link.status !== "converted" || !link.targetUrl) continue;
    if (!isAllowedUrl(link.targetUrl, [])) continue;
    const key = stripTrackingParams(String(link.rawUrl ?? ""));
    if (!key || !isAllowedUrl(key, [])) continue;
    out.push({ key, link, targetUrl: link.targetUrl });
  }
  return out;
}

/** 同归一化键已有多行时优先更新 provider!='' 的推广行，避免误改无归因原链行 */
function byRawKey(rows: readonly LinkRow[]): Map<string, { id: number; provider: string }> {
  const byRaw = new Map<string, { id: number; provider: string }>();
  for (const row of rows) {
    const key = stripTrackingParams(String(row.raw_url ?? ""));
    if (!key) continue;
    const provider = String(row.provider ?? "");
    const prev = byRaw.get(key);
    if (!prev || (!prev.provider && provider)) byRaw.set(key, { id: Number(row.id), provider });
  }
  return byRaw;
}

/** 同一事务内完成 SELECT + 全部 UPDATE/INSERT：并发调用不再读到旧快照堆重复行 */
function writeInTransaction(db: TxDb, postId: number, eligible: readonly EligibleLink[]): number {
  const rows =
    db.exec(`SELECT id, raw_url, provider FROM post_links WHERE post_id = ${postId}`)[0]?.values ??
    [];
  const byRaw = byRawKey(
    rows.map((row) => ({
      id: Number(row[0]),
      raw_url: String(row[1] ?? ""),
      provider: String(row[2] ?? ""),
    }))
  );

  let written = 0;
  for (const { key, link, targetUrl } of eligible) {
    try {
      const existing = byRaw.get(key);
      if (existing) {
        db.run(`UPDATE post_links SET target_url = ?, label = ?, provider = ? WHERE id = ?`, [
          targetUrl,
          link.label,
          link.provider,
          existing.id,
        ]);
      } else {
        db.run(
          `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
           VALUES (?, ?, ?, ?, 0, ?)`,
          [postId, key, targetUrl, link.label, link.provider]
        );
        const newId = db.exec("SELECT last_insert_rowid() AS id")[0]?.values?.[0]?.[0];
        if (newId) byRaw.set(key, { id: Number(newId), provider: link.provider });
      }
      written += 1;
    } catch {
      /* 单条写失败只丢这一条，不能中断其它链接或调用方主流程 */
    }
  }
  return written;
}

/** 注入的 db stub 无 transaction 时的回退路径：沿用既有异步 all/run/insert 口径 */
async function writeWithoutTransaction(
  postId: number,
  eligible: readonly EligibleLink[]
): Promise<number> {
  const rows = await all<LinkRow>(
    `SELECT id, raw_url, provider FROM post_links WHERE post_id = ?`,
    [postId]
  );
  const byRaw = byRawKey(rows);
  let written = 0;
  for (const { key, link, targetUrl } of eligible) {
    try {
      const existing = byRaw.get(key);
      if (existing) {
        await run(`UPDATE post_links SET target_url = ?, label = ?, provider = ? WHERE id = ?`, [
          targetUrl,
          link.label,
          link.provider,
          existing.id,
        ]);
      } else {
        const newId = await insert(
          `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
           VALUES (?, ?, ?, ?, 0, ?)`,
          [postId, key, targetUrl, link.label, link.provider]
        );
        if (newId) byRaw.set(key, { id: Number(newId), provider: link.provider });
      }
      written += 1;
    } catch {
      /* 单条写失败只丢这一条，不能中断其它链接或调用方主流程 */
    }
  }
  return written;
}

/**
 * 把 converted 结果写进 post_links。
 *
 * 必须沿用 stripTrackingParams 归一化匹配：转链侧 rawUrl 可能带 utm/spm/hash，
 * 而入库侧已剔除；逐字符比对会给同一商品插第二行，详情页只渲染 links[0]，
 * 转链结果反而永远点不到。先 UPDATE 同 (post_id, raw_url) 行，找不到才 INSERT。
 * 无合格 converted 结果时连 SELECT 都不发（未配置 = 零请求零写库）；
 * SELECT + 全部写操作包进单个事务，杜绝并发重复行。
 */
export async function storeAffiliateLinks(
  postId: number,
  links: readonly AffiliateLink[],
  deps?: { transaction?: StoreTx | undefined }
): Promise<number> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return 0;
  const eligible = eligibleLinks(links);
  if (!eligible.length) return 0;
  // 显式注入无 transaction 的 stub 时回退同步执行（不破坏既有 db stub）
  if (deps && !deps.transaction) return writeWithoutTransaction(postId, eligible);
  const tx: StoreTx = deps?.transaction ?? transaction;
  return await tx((db) => writeInTransaction(db, postId, eligible));
}

/**
 * autolink 兜底挂链：只兜「真没链」的帖 —— post_links 无任何 provider!='' 行，
 * 且无商品域 raw 链接（jd/淘宝系/多多系/uland）。判据与写库口径见 src/lib/autolink.ts；
 * 写库仍走 storeAffiliateLinks 收口（白名单 + 归一化 UPDATE/INSERT + monetizable 触发器）。
 * 每帖最多 1 条 provider='pdd' 行；任何异常只丢兜底，不影响主流程。
 */
async function maybeAutolinkPdd(
  postId: number,
  opts: { content: string; title?: string | undefined; pdd?: AffiliateDeps["pdd"] },
  deadline: number
): Promise<number> {
  const title = typeof opts.title === "string" ? opts.title.trim() : "";
  if (!Number.isSafeInteger(postId) || postId <= 0 || !title) return 0;
  const rows = await all<{ provider: string | null; raw_url: string }>(
    `SELECT provider, raw_url FROM post_links WHERE post_id = ?`,
    [postId]
  );
  if (rows.some((r) => String(r.provider ?? "") !== "")) return 0;
  if (rows.some((r) => isProductDomainRawUrl(String(r.raw_url ?? "")))) return 0;
  // 归因位与主转链链路同口径：post_<id>，供多多侧按帖对账
  const pdd: Partial<PddDeps> = {
    ...(opts.pdd ?? {}),
    subUnionId: opts.pdd?.subUnionId ?? `post_${postId}`,
  };
  const outcome = await autolinkPdd({
    title,
    content: opts.content,
    postId,
    deadline,
    pdd,
  });
  if (!outcome.link) return 0;
  // label 与 affiliate.ts 的 LABELS.pdd 同文案；守卫（白名单/归一化）由 storeAffiliateLinks 统一执行
  return storeAffiliateLinks(postId, [
    {
      provider: "pdd",
      rawUrl: outcome.link.rawUrl,
      status: "converted",
      targetUrl: outcome.link.targetUrl,
      label: "去拼多多购买",
    },
  ]);
}

/** 转换 + 落库的一次性入口：采集 / 正文回填 / 后台建帖共用同一预算与幂等规则 */
export async function convertAndStoreAffiliateLinks(
  opts: { postId: number; content: string; title?: string | undefined } & AffiliateDeps
): Promise<number> {
  const startedAt = Date.now();
  const budgetMs = Math.max(50, opts.budgetMs ?? INGEST_AFFILIATE_BUDGET_MS);
  try {
    const links = await convertAffiliateLinks(opts.content, { ...opts, budgetMs });
    let written = await storeAffiliateLinks(opts.postId, links);
    // autolink 兜底：常规 URL 一条都没挂上（或本来就没链）时，按标题关键词搜拼多多
    // 唯一候选商品挂推广链。共享同一轮预算（deadline 到点不再发新请求）；
    // 开关未开 = 零请求零写库；任何异常都降级，绝不影响入库主流程。
    try {
      written += await maybeAutolinkPdd(
        opts.postId,
        { content: opts.content, title: opts.title, pdd: opts.pdd },
        startedAt + budgetMs
      );
    } catch {
      /* autolink 降级：兜底失败只丢这一条 */
    }
    return written;
  } catch {
    /* provider 或 DB 任一环节异常都只降级为「本次不转链」 */
    return 0;
  }
}
