import Link from "next/link";

import { canOptimize } from "@/lib/image-hosts";
import { imgProxyUrl } from "@/lib/img-proxy";
import { getOfficialRankTopPicks } from "@/lib/queries";

/**
 * 「三平台热销 · TOP3」内容位（Server Component，零客户端 JS）。
 *
 * 2026-12-31 用户指令：原淘宝联盟物料广告位整体换成
 * 三平台（京东 / 淘宝 / 拼多多）高佣榜前 3 的内容 —— 即「官方热榜」频道里
 * 各平台热销榜最新 TOP1..TOP3 已发布帖（最多 3×3=9 条），点击进入站内详情页 /p/<id>。
 *
 * 组件名与 props 沿用 TbMaterialPicks：四个挂载页（首页 / 频道页 / 搜索页 / 详情页）
 * 与 tests/seo-geo.test.ts 的挂载契约不可变更；keyword / category / limit / rotationKey
 * 仅为兼容保留，不再参与取数（广告文案与淘宝物料请求已移除）。
 *
 * hideAds 为真或无可用帖子时返回 null（零输出）。
 */
type TbMaterialPicksProps = {
  keyword: string;
  hideAds?: boolean;
  limit?: number;
  /** 已由 normalizeCategory 白名单化的品类；兼容保留，不再用于广告归因。 */
  category?: string;
  /** 兼容保留：原淘宝物料位轮换种子，现内容按平台与榜单名次固定输出。 */
  rotationKey?: string;
};

export default async function TbMaterialPicks({ hideAds = false }: TbMaterialPicksProps) {
  if (hideAds) return null;

  const picks = await getOfficialRankTopPicks();
  if (!picks.length) return null;

  return (
    <section className="panel" aria-label="三平台热销 · TOP3">
      <div className="panel-head">
        <span className="panel-title">三平台热销 · TOP3</span>
      </div>
      <ul className="rank-list">
        {picks.map((pick) => {
          // CSP 是 img-src 'self'，不能直连站外图床；仅白名单图床经同源 /api/img 代理输出缩略图。
          const thumb = pick.image && canOptimize(pick.image) ? imgProxyUrl(pick.image) : "";
          return (
            <li key={pick.id}>
              <Link href={`/p/${pick.id}`}>
                {thumb ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumb}
                    alt=""
                    width={48}
                    height={48}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    style={{
                      width: 48,
                      height: 48,
                      objectFit: "cover",
                      borderRadius: 6,
                      flex: "0 0 48px",
                    }}
                  />
                ) : null}
                <span className="rank-title">{pick.title}</span>
                <span className="rank-hot">
                  {pick.price !== null ? `¥${pick.price}` : "查看详情"}
                </span>
                <small>
                  {pick.platform}热销榜 · TOP{pick.rank}
                </small>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
