/**
 * 404 页「返回上一页」的纯判定，客户端组件与 node:test 共用。
 *
 * 只有在浏览器确实有上一页、且上一页来自本站时才走 history.back()；
 * 直接打开、新标签页、跨站跳入或畸形 referrer 一律回首页，避免把用户送出站。
 */
export function shouldFallbackBack(
  referrer: string,
  historyLength: number,
  origin: string = ""
): boolean {
  if (!Number.isFinite(historyLength) || historyLength <= 1) return true;
  if (!referrer || !origin) return true;
  try {
    return new URL(referrer).origin !== origin;
  } catch {
    return true;
  }
}
