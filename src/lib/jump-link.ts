/**
 * /jump 的「库内已有推广链」解析：只读 post_links，不发起任何联盟 API 请求。
 *
 * 渲染期把正文链接写成 /jump?u=...&p=<postId>，真正的转链结果在入库/回填时
 * 已落库。点击时按「同帖子 + raw_url 归一化后相同 + provider 非空」找我方
 * 推广链，命中就把目标换成 target_url；找不到就跳原链。
 *
 * 两个安全不变量：
 * 1. 原链必须先过 allowedExternalUrl，非白名单域名不能靠「库里有推广链」
 *    借 /jump 变开放重定向；
 * 2. 替换后的推广链再过一次 allowedExternalUrl，库内脏数据不能绕过闸门；
 *    只有过白名单的推广行才算「有推广目标」，脏行回落原链（原链已经过闸门），
 *    不返回开放重定向，也不能让上游归因链绕过拦截。
 *
 * 查库失败一律当未命中：降级跳原链，绝不让 /jump 500 或阻断用户点击。
 */
import { allowedExternalUrl } from "./allowlist";
import { all } from "./db";
import { stripTrackingParams } from "./jd-union.ts";
import { isUpstreamAffiliateLink } from "./shop-link.ts";

type MonetizedJumpLinkRow = {
  id: number;
  raw_url: string;
  target_url: string;
  channel_slug: string;
};

type MonetizedJumpLink = {
  id: number;
  target_url: string;
  channel_slug: string;
};

/**
 * 找同帖已转链的推广行。归一化口径与 ingest.ts:415 一致（stripTrackingParams），
 * 避免 utm/hash/默认端口差异导致「库里有但 /jump 认不出」。
 * 连 posts/channels 只为拿 channel_slug 给点击统计，不改变命中口径。
 *
 * 归一化匹配的行可能有多条（按 id ASC）：逐行校验 target_url，返回第一条
 * 通过白名单的行；首行脏目标不能让后面的合法推广行饿死。全部非法返回 null。
 */
export async function findMonetizedJumpLink(
  postId: number | null,
  rawUrl: string,
  extraHosts: string[] = []
): Promise<MonetizedJumpLink | null> {
  if (!Number.isInteger(postId) || !postId || postId <= 0) return null;
  const key = stripTrackingParams(rawUrl);
  try {
    const rows = await all<MonetizedJumpLinkRow>(
      `SELECT l.id, l.raw_url, l.target_url, COALESCE(c.slug, '') AS channel_slug
         FROM post_links l
         LEFT JOIN posts p ON p.id = l.post_id
         LEFT JOIN channels c ON c.id = p.channel_id
        WHERE l.post_id = ? AND l.provider <> '' AND l.target_url <> ''
        ORDER BY l.id ASC`,
      [postId]
    );
    for (const row of rows) {
      if (stripTrackingParams(row.raw_url) !== key) continue;
      if (!allowedExternalUrl(row.target_url, extraHosts)) continue;
      return { id: row.id, target_url: row.target_url, channel_slug: row.channel_slug ?? "" };
    }
    return null;
  } catch {
    /* 老库无 provider 列 / 读库失败：降级跳原链 */
    return null;
  }
}

/**
 * 找同帖已转链的推广目标（只认白名单内的推广行），委托 findMonetizedJumpLink。
 */
export async function findMonetizedJumpTarget(
  postId: number | null,
  rawUrl: string,
  extraHosts: string[] = []
): Promise<string | null> {
  const promo = await findMonetizedJumpLink(postId, rawUrl, extraHosts);
  return promo?.target_url ?? null;
}

/**
 * /jump 点击归因的「胜出行」判定（纯查询 + 白名单校验，不写库）。
 *
 * 只有库内推广行确实命中、target_url 过白名单、且归一化后的目标就是本次 302
 * 实际跳转目标时才返回归因信息；脏推广链回落原链 / 无 postId / 未命中一律 null，
 * 避免把用户的点击记到没有佣金的上游链上。
 */
export async function findWinningJumpLink(
  rawUrl: string,
  postId: number | null,
  finalTarget: URL | null,
  extraHosts: string[] = []
): Promise<{ id: number; channel_slug: string } | null> {
  if (!Number.isInteger(postId) || !postId || postId <= 0 || !finalTarget) return null;
  const promo = await findMonetizedJumpLink(postId, rawUrl, extraHosts);
  if (!promo) return null;
  const promoTarget = allowedExternalUrl(promo.target_url, extraHosts);
  if (!promoTarget || promoTarget.href !== finalTarget.href) return null;
  return { id: promo.id, channel_slug: promo.channel_slug };
}

/**
 * /jump 的上游归因链拦截（纯判定，便于单测；不改 findMonetizedJumpTarget 语义）。
 *
 * 与 /go 同口径：原链仍是上游联盟归因链、且该帖没有已落库且过白名单的我方
 * 推广目标时，点击必须回详情页，不能替上游结算佣金。有合法推广目标时返回
 * false，继续走 resolveJumpTarget 的白名单二次校验；非法 / 无 postId 同样
 * 返回 false（原行为）。
 */
export function shouldBlockUpstreamJump(
  rawUrl: string,
  postId: number | null,
  monetizedTarget: string | null
): boolean {
  return (
    typeof postId === "number" &&
    Number.isInteger(postId) &&
    postId > 0 &&
    isUpstreamAffiliateLink(rawUrl) &&
    !monetizedTarget
  );
}

/**
 * 给出 /jump 最终目标；null 表示原链非法，路由应返回 403。
 * extraHosts 由路由每次请求从 sources 表读取并过滤，行为与 /go 一致。
 */
export async function resolveJumpTarget(
  rawUrl: string,
  postId: number | null,
  extraHosts: string[] = []
): Promise<URL | null> {
  const original = allowedExternalUrl(rawUrl, extraHosts);
  if (!original) return null;

  const monetized = await findMonetizedJumpTarget(postId, rawUrl, extraHosts);
  if (!monetized) return original;

  // 库内的 target_url 也是外部输入：必须二次过闸门，不能因为 provider 非空就信任。
  return allowedExternalUrl(monetized, extraHosts) ?? original;
}
