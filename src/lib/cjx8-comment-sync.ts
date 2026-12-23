import { CJX8_COMMENT_SOURCE } from "./cjx8-comments.ts";
import { fetchCjx8Comments } from "./cjx8-comment-fetch.ts";
import { saveUpstreamComments } from "./upstream-comments.ts";

/**
 * cjx8（超级线报）详情页评论同步。
 *
 * 抓取与 SSRF/熔断边界见 cjx8-comment-fetch.ts（独立成纯抓取模块，便于回补脚本复用）；
 * 入库时按 `[链接]` 占位保存评论链接并统一转链（见 upstream-comments.ts）。
 */
export { fetchCjx8Comments };

/** 抓取 + 去重落库（含评论链接），返回新增条数 */
export async function syncCjx8Comments(
  postId: number,
  postUrl: string,
  postPublishedAt?: string
): Promise<number> {
  if (!postId) return 0;
  const list = await fetchCjx8Comments(postUrl, postPublishedAt);
  return saveUpstreamComments(postId, CJX8_COMMENT_SOURCE, list);
}
