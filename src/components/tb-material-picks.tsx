import { signLinkToken } from "@/lib/link-token";
import { searchTbMaterials } from "@/lib/tb-material";

/**
 * 「相关好物 · 广告」独立广告位（Server Component，零客户端 JS）。
 *
 * 物料 item_id 是加密串，无法与正文数字 ID 对应，因此这里是关键词维度的独立推荐位，
 * 文案明确标注广告与来源，不声称是正文同款。
 *
 * 未配置 / hideAds / 取数为空 / token 生成失败都返回 null（零输出）。
 * 页面挂载由调用方完成；本组件不碰任何现有页面文件。
 */
type TbMaterialPicksProps = {
  keyword: string;
  hideAds?: boolean;
  limit?: number;
};

const DEFAULT_LIMIT = 4;
const MAX_PICKS = 8;

export default async function TbMaterialPicks({
  keyword,
  hideAds = false,
  limit = DEFAULT_LIMIT,
}: TbMaterialPicksProps) {
  if (hideAds) return null;
  const q = typeof keyword === "string" ? keyword.trim() : "";
  if (!q) return null;

  const picks = await searchTbMaterials(q);
  if (!picks.length) return null;

  const requested = Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT;
  const count = Math.max(0, Math.min(requested, MAX_PICKS));
  if (!count) return null;

  const rows = picks.slice(0, count).flatMap((pick, index) => {
    let token: string;
    try {
      token = signLinkToken(pick.promoUrl);
    } catch {
      return [];
    }
    if (!token) return [];
    return [
      {
        key: `${pick.promoUrl}-${index}`,
        href: `/link/${encodeURIComponent(token)}`,
        pick,
      },
    ];
  });
  if (!rows.length) return null;

  return (
    <section className="panel" aria-label="相关好物 · 广告">
      <div className="panel-head">
        <span className="panel-title">相关好物 · 广告</span>
      </div>
      <ul className="rank-list">
        {rows.map(({ key, href, pick }) => (
          <li key={key}>
            <a href={href} rel="nofollow noopener sponsored" target="_blank">
              <span className="rank-title">{pick.title}</span>
              <span className="rank-hot">{pick.price ? `¥${pick.price}` : "查看详情"}</span>
              <small>广告 · 淘宝联盟提供 · 与本文内容无对应关系</small>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
