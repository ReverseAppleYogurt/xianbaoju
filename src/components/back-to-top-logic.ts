/**
 * 回到顶部按钮的纯判定，客户端组件与 node:test 共用。
 *
 * 只有页面纵向滚动超过阈值才显示；首屏、负向回弹与异常数值一律隐藏，
 * 避免刚进页面就有一个按钮压在正文上。
 */
export const BACK_TO_TOP_THRESHOLD = 400;

export function shouldShowBackToTop(scrollY: number, threshold = BACK_TO_TOP_THRESHOLD): boolean {
  if (!Number.isFinite(scrollY) || scrollY < 0) return false;
  return scrollY > threshold;
}
