/**
 * 站点对外展示的可选配置。
 *
 * 全部通过 NEXT_PUBLIC_* 注入：没配置时页面隐藏对应字段或显示中性空态，
 * 绝不把「【待填】/ 示例 / example.com / 备案办理中」这类占位内容带到线上。
 * 生产只需在 .env.local 配好这些键并执行一次 build，不需要改页面代码。
 */
const read = (value?: string) => (value ?? "").trim();

export const SITE_URL = read(process.env.NEXT_PUBLIC_SITE_URL);
export const SITE_NAME = read(process.env.NEXT_PUBLIC_SITE_NAME) || "线报局";
export const LEGAL_ENTITY = read(process.env.NEXT_PUBLIC_LEGAL_ENTITY);
export const CONTACT_EMAIL = read(process.env.NEXT_PUBLIC_CONTACT_EMAIL);
export const ICP_NUMBER = read(process.env.NEXT_PUBLIC_ICP_NUMBER);
export const GROUP_NUMBER = read(process.env.NEXT_PUBLIC_GROUP_NUMBER);
export const GROUP_QR_URL = read(process.env.NEXT_PUBLIC_GROUP_QR_URL);
export const OG_IMAGE_URL = read(process.env.NEXT_PUBLIC_OG_IMAGE_URL);

export type FriendLink = { name: string; url: string; desc: string };

/** 友链是运营数据，只接受 https 外链；JSON 解析失败一律按「暂无友链」处理 */
function parseFriendLinks(raw: string): FriendLink[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .filter(
        (item) =>
          typeof item.name === "string" &&
          typeof item.url === "string" &&
          /^https:\/\//.test(item.url)
      )
      .slice(0, 24)
      .map((item) => ({
        name: String(item.name).slice(0, 40),
        url: String(item.url),
        desc: typeof item.desc === "string" ? item.desc.slice(0, 80) : "",
      }));
  } catch {
    return [];
  }
}

export const FRIEND_LINKS: FriendLink[] = parseFriendLinks(
  read(process.env.NEXT_PUBLIC_FRIEND_LINKS)
);
