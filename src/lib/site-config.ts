/**
 * 站点对外展示的可选配置。
 *
 * 除备案号外全部通过 NEXT_PUBLIC_* 注入：没配置时页面隐藏对应字段或显示中性空态，
 * 绝不把「【待填】/ 示例 / example.com / 备案办理中」这类占位内容带到线上。
 * 备案号已真实通过审核，内置可信兜底；env 只允许同号，其余值一律回落。
 * 生产只需在 .env.local 配好这些键并执行一次 build，不需要改页面代码。
 */
const read = (value?: string) => (value ?? "").trim();

/** 工信部备案查询入口，三处备案号展示共用 */
export const ICP_QUERY_URL = "https://beian.miit.gov.cn/";
/** 已通过审核的真实备案号，不再由空环境变量控制展示 */
export const ICP_NUMBER_FALLBACK = "闽ICP备2026049182号-1";
/** 备案号由人类给定且唯一，env 只允许同号 */
export function resolveIcpNumber(raw?: string): string {
  const candidate = read(raw);
  return candidate === ICP_NUMBER_FALLBACK ? candidate : ICP_NUMBER_FALLBACK;
}

export const SITE_URL = read(process.env.NEXT_PUBLIC_SITE_URL);
export const SITE_NAME = read(process.env.NEXT_PUBLIC_SITE_NAME) || "线报局";
export const LEGAL_ENTITY = read(process.env.NEXT_PUBLIC_LEGAL_ENTITY);
export const CONTACT_EMAIL = read(process.env.NEXT_PUBLIC_CONTACT_EMAIL);
export const ICP_NUMBER = resolveIcpNumber(process.env.NEXT_PUBLIC_ICP_NUMBER);
/** 公安备案查询入口，链接按备案号定位到官方查询页 */
export const MPS_QUERY_URL = "https://beian.mps.gov.cn/#/query/webSearch?code=35040002000293";
/** 人类 2026-12-24 提供的公安备案号，与 ICP 备案号并列展示 */
export const MPS_RECORD_NUMBER = "闽公网安备35040002000293号";
export const GROUP_NUMBER = read(process.env.NEXT_PUBLIC_GROUP_NUMBER);
export const GROUP_QR_URL = read(process.env.NEXT_PUBLIC_GROUP_QR_URL);
/**
 * 群二维码图片：默认指向 public/group-qr.jpg（同源，构建即带上，无需 build-arg 注入）；
 * 也允许用 NEXT_PUBLIC_GROUP_QR_IMAGE 覆盖为其他同源路径或 https 图片直链。
 * 页面经 groupQrImageSrc 校验后渲染，外链走 /api/img 签名代理。
 */
export const GROUP_QR_IMAGE = read(process.env.NEXT_PUBLIC_GROUP_QR_IMAGE) || "/group-qr.jpg";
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
