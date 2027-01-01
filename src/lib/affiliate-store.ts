/**
 * 转链结果落库的唯一实现（采集 / 正文回填 / 后台建帖共用）。
 *
 * 为什么不放进 affiliate.ts：那个模块是纯转链入口，很多单测直接 import 它、不走测试用的
 * .ts 解析钩子。一旦在里面 import db.ts（db 及其依赖大量使用无扩展名相对导入），
 * 纯单测进程会直接 ERR_MODULE_NOT_FOUND。写库能力单独成文件，调用方才是命中真实入库链路的
 * ingest / detail-backfill / queries，它们的测试本来就有 loader。
 */
import { all, insert, run } from "./db";
import { isAllowedUrl } from "./allowlist.ts";
import { stripTrackingParams } from "./jd-union.ts";
import { convertAffiliateLinks } from "./affiliate.ts";
import type { AffiliateDeps, AffiliateLink } from "./affiliate.ts";

/** 采集/回填/后台建帖共用的单帖预算：不因为覆盖更多入口而放宽 */
export const INGEST_AFFILIATE_BUDGET_MS = 5_000;

/**
 * 把 converted 结果写进 post_links。
 *
 * 必须沿用 stripTrackingParams 归一化匹配：转链侧 rawUrl 可能带 utm/spm/hash，
 * 而入库侧已剔除；逐字符比对会给同一商品插第二行，详情页只渲染 links[0]，
 * 转链结果反而永远点不到。先 UPDATE 同 (post_id, raw_url) 行，找不到才 INSERT。
 * 没有任何 converted 结果时连 SELECT 都不发（未配置 = 零请求零写库）。
 */
export async function storeAffiliateLinks(
  postId: number,
  links: readonly AffiliateLink[]
): Promise<number> {
  if (!Number.isSafeInteger(postId) || postId <= 0 || !links.length) return 0;

  const rows = await all<{ id: number; raw_url: string }>(
    `SELECT id, raw_url FROM post_links WHERE post_id = ?`,
    [postId]
  );
  const byRaw = new Map<string, number>();
  for (const row of rows) {
    const key = stripTrackingParams(String(row.raw_url ?? ""));
    if (key && !byRaw.has(key)) byRaw.set(key, Number(row.id));
  }

  let written = 0;
  for (const result of links) {
    if (result.status !== "converted" || !result.targetUrl) continue;
    if (!isAllowedUrl(result.targetUrl, [])) continue;
    const key = stripTrackingParams(String(result.rawUrl ?? ""));
    if (!key || !isAllowedUrl(key, [])) continue;
    try {
      const existingId = byRaw.get(key);
      if (existingId) {
        await run(`UPDATE post_links SET target_url = ?, label = ?, provider = ? WHERE id = ?`, [
          result.targetUrl,
          result.label,
          result.provider,
          existingId,
        ]);
      } else {
        const newId = await insert(
          `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
           VALUES (?, ?, ?, ?, 0, ?)`,
          [postId, key, result.targetUrl, result.label, result.provider]
        );
        if (newId) byRaw.set(key, Number(newId));
      }
      written += 1;
    } catch {
      /* 单条写失败只丢这一条，不能中断其它链接或调用方主流程 */
    }
  }
  return written;
}

/** 转换 + 落库的一次性入口：采集 / 正文回填 / 后台建帖共用同一预算与幂等规则 */
export async function convertAndStoreAffiliateLinks(
  opts: { postId: number; content: string } & AffiliateDeps
): Promise<number> {
  try {
    const links = await convertAffiliateLinks(opts.content, opts);
    return await storeAffiliateLinks(opts.postId, links);
  } catch {
    /* provider 或 DB 任一环节异常都只降级为「本次不转链」 */
    return 0;
  }
}
