/**
 * 允许交给 next/image 优化的图床白名单（单一来源，next.config 与组件共用）。
 *
 * 为什么必须是白名单而不是 `hostname: "**"`：
 * next/image 的 optimizer 由**服务器**发起请求，通配等于把站点变成任意 URL 的 SSRF 代理。
 *
 * 为什么组件侧还要再判一次：
 * 不在白名单的域名会让 <Image> 直接抛错（开发模式整页渲染中断，生产返回 400 破图）。
 * 采集源随时会带来新图床（实测线报酷「免费」栏目的图来自 mf927.com），
 * 组件必须先判断再决定用 optimizer 还是原生 img，不能让一张图拖垮整个列表。
 */
export const IMAGE_HOSTS: string[] = [
  "sogoucdn.com",
  "sinaimg.cn",
  "360buyimg.com",
  "alicdn.com",
  "doubanio.com",
  "zdmimg.com",
  "pddpic.com",
  "ixbk.net",
  "xianbao.fun",
  "xianbao.net",
  "ffquan.cn",
  "yuebuy.cn",
  "xiaodigu.cn",
  "tky.com",
  "qpic.cn",
  "zuanke8.cn",
  "coolapk.com",
  // 线报酷「免费」栏目（2026-11 新增）使用的图床
  "mf927.com",
  "jd.com",
];

/**
 * 供 next.config.ts 使用：把白名单展开成 Next 的 remotePatterns。
 * `**.host` 匹配任意子域（图片 CDN 通常是 img01./wx1./img14. 这种）。
 */
export const IMAGE_REMOTE_PATTERNS = IMAGE_HOSTS.map((hostname) => ({
  protocol: "https" as const,
  hostname: `**.${hostname}`,
}));

/**
 * 只有 https + 白名单域名才走 optimizer；
 * 其余（http、相对路径、未知域名、非法 URL）一律回退原生 img，零破图风险。
 */
export function canOptimize(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return IMAGE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}
