// 站长平台验证 meta 的唯一真值源：环境变量名 → meta name 映射。
// 值由部署侧 .env.local 注入（restart 生效，无需 rebuild），未配置的项不输出，
// 避免把占位 token 发到线上。新增平台只改本表 + docs/SEO-GEO管理手册.md §4.2；
// 接线与行为由 tests/seo-geo.test.ts 与 scripts/seo-geo-audit.mjs 双门禁锁定。
export const OTHER_VERIFICATION_ENV: ReadonlyArray<readonly [env: string, metaName: string]> = [
  ["BAIDU_SITE_VERIFICATION", "baidu-site-verification"],
  ["BING_SITE_VERIFICATION", "msvalidate.01"],
  ["SANLIU_SITE_VERIFICATION", "360-site-verification"],
  ["SOGOU_SITE_VERIFICATION", "sogou_site_verification"],
  ["SHENMA_SITE_VERIFICATION", "shenma-site-verification"],
];

export interface SiteVerificationMetadata {
  google?: string;
  other?: Record<string, string>;
}

export function buildSiteVerificationMetadata(
  env: Record<string, string | undefined>
): SiteVerificationMetadata {
  const result: SiteVerificationMetadata = {};
  const google = env.GOOGLE_SITE_VERIFICATION?.trim();
  if (google) result.google = google;
  const other: Record<string, string> = {};
  for (const [envName, metaName] of OTHER_VERIFICATION_ENV) {
    const value = env[envName]?.trim();
    if (value) other[metaName] = value;
  }
  if (Object.keys(other).length > 0) result.other = other;
  return result;
}
