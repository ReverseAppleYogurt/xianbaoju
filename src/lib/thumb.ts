import { canOptimize } from "./image-hosts";

/**
 * 列表缩略图的**单个** optimizer URL。
 *
 * `next/image` 会为一共 16 个候选宽度（deviceSizes + imageSizes）生成 srcset，
 * 而列表缩略图固定 40px 显示、由 CSS 锁死尺寸，其余 15 个候选完全用不上。
 * 每个候选都把来源 URL（尤其是 sogoucdn 代理 URL，编码后 265B）重抄一遍：
 * 实测生产首页 35 张图的 srcset 合计 **114,980 B（占 HTML 37%）**，
 * 单个 `<img>` 标签长达 4,292 B，而实际文字内容只有约 200 B。
 *
 * 这里只取一个 96px 候选（覆盖 2× 屏的 40px 显示），保留 optimizer 的降采样收益，
 * 把每张图的 HTML 从 ~4 KB 降到 ~300 B。
 *
 * 白名单外的图床（采集源随时会带新域名）仍走原图，避免 optimizer 400 破图。
 */
export function thumbSrc(url: string): string {
  if (!canOptimize(url)) return url;
  // w=96 属于 Next 默认 imageSizes；q=75 是默认质量，二者都必须是合法值否则 400
  return `/_next/image?url=${encodeURIComponent(url)}&w=96&q=75`;
}
