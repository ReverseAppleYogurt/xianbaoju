/**
 * 列表分页 URL 生成（纯函数，方便单测）。
 *
 * 聚合栏目（线报酷 `/category-weibo/` 这类）一页只挂 100 条、按时间倒序，翻页才拿得到
 * 老一点的内容；不翻页的话，更新慢的博主永远进不来（频道一直是空的）。
 *
 * 约定：
 * - `pageUrl` 给了模板就用模板，`{n}` 会被替换成页码；
 * - 没给模板就按常见约定在域名后加序号：`https://site/category-x/` → `https://site/category-x/2/`；
 * - 第 1 页永远用源自己的 url（避免模板写错把首页也改掉）。
 */

/** listPosts 的页码封顶；sitemap 分片上限也复用此值，避免索引声明取不到的分片 */
export const LIST_POSTS_MAX_PAGE = 200;

/** 列表页允许搜索引擎索引的最大页码；更深的分页仍可访问（follow），但 noindex 防止薄内容泛滥 */
export const INDEXABLE_PAGE_LIMIT = 10;

export function buildPageUrls(
  sourceUrl: string,
  opts: { pages?: number; pageUrl?: string } = {}
): string[] {
  const total = Math.max(1, Math.min(Math.floor(Number(opts.pages ?? 1)) || 1, 10));
  if (total === 1) return [sourceUrl];

  const urls = [sourceUrl];
  for (let n = 2; n <= total; n++) {
    if (opts.pageUrl) {
      urls.push(String(opts.pageUrl).replace(/\{n\}/g, String(n)));
      continue;
    }
    try {
      const u = new URL(sourceUrl);
      // 只在路径末尾加序号，保留 query/hash
      const dir = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
      u.pathname = `${dir}${n}/`;
      urls.push(u.toString());
    } catch {
      break;
    }
  }
  return urls;
}
