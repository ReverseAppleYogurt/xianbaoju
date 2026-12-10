/**
 * 唯品会联盟渠道配置：当前只承载推广位 PID，不发起任何网络请求。
 *
 * 与 jd/pdd/tb 一样遵守「未配置 = 零请求」：只有 VIP_UNION_ENABLED === "1"
 * 且 VIP_UNION_PID 非空时才返回配置；缺项一律返回 null，调用方据此禁用整路。
 * 完整 API 转链需要企业开发者认证、商务审核与 OAuth 授权，尚未接入，
 * 因此这里不定义 apiUrl / appKey，避免误以为已可转链。
 */
export type VipUnionConfig = {
  pid: string;
};

function env(name: string): string {
  const value = process.env[name];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function readVipUnionConfig(): VipUnionConfig | null {
  if (env("VIP_UNION_ENABLED") !== "1") return null;
  const pid = env("VIP_UNION_PID");
  if (!pid) return null;
  return { pid };
}
