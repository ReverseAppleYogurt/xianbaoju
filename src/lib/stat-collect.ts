/**
 * PV 采集的纯判定逻辑。单独成文件是为了绕开 next/server 裸模块：
 * proxy.ts 由 Next 打包，node:test 的 extensionless loader 无法直接 import 它，
 * 把可测部分下沉后，采集规则就能像 admin-gate / body-guard 一样被单测断言。
 */
const STATIC_ASSET_RE = /\.(?:js|css|png|jpg|svg|ico|txt|xml|webmanifest|map)$/i;

/** 413 / admin 404 / 非法详情页 404 三个早退分支不会走到采集点，这里只判定正常路径 */
export function shouldCollectPv(pathname: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (pathname === "/api" || pathname.startsWith("/api/")) return false;
  if (pathname.startsWith("/admin")) return false;
  if (pathname === "/go" || pathname.startsWith("/go/")) return false;
  if (pathname.startsWith("/_next/")) return false;
  if (pathname === "/favicon.ico" || pathname === "/icon.svg") return false;
  if (STATIC_ASSET_RE.test(pathname)) return false;
  return true;
}

/**
 * 探针/机器人 UA 过滤：自家 self-heal.sh 等健康检查用 curl 直打首页，
 * 每 6~7 秒一次，会把 PV/UV 灌水（2026-11-20 实测占当日 PV 的 98%）。
 * 只按 UA 前缀判断，不拦 IP：真实访客 IE/Safari/Chrome 的 UA 都不会以 curl/ 开头。
 * 注意这是「统计降噪」而非安全边界，伪造 UA 的机器人仍可写入，不影响后台鉴权。
 */
const PROBE_UA_RE = /^(curl|Wget|python-requests|Go-http-client)\//i;
export function isProbeUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false;
  return PROBE_UA_RE.test(ua.trim());
}
