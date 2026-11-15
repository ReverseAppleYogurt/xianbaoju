import {
  CJX8_COMMENT_SOURCE,
  isCjx8PostUrl,
  looksWaf,
  parseComments,
  type ParsedComment,
} from "./cjx8-comments.ts";
import { saveUpstreamComments } from "./upstream-comments.ts";
import { assertPublicUrl } from "./ssrf.ts";

/**
 * cjx8（超级线报）详情页评论同步。
 *
 * 与线报酷（news.ixbk.net）的区别：cjx8 的帖子走官方 OpenAPI 入库，接口不返回评论，
 * 只有帖子页 `/post/<id>` 的 HTML 里有 `.comment-item`。因此评论必须在入库后单独回访一次。
 *
 * 边界：
 * - 只认 `https://cjx8.com/post/<digits>`，其它 URL 一律不发请求（避免把用户可控的
 *   source_url 变成 SSRF 入口）；仍走 `assertPublicUrl` 做协议/内网校验；
 * - 单帖 8 秒超时、页面截断 512KB：评论区在首屏，没必要把整页读进内存；
 * - WAF/人机校验页直接当作「没有评论」返回，不重试也不报错（重试只会更快被封）；
 * - 失败一律抛给调用方，由调用方降级（实时入库路径里只记日志，不打断采集）。
 */
const FETCH_TIMEOUT_MS = 8_000;
const MAX_HTML_CHARS = 512 * 1024;
/** cjx8 对 bot UA 返回校验页，必须用普通浏览器 UA（与详情页抓取保持一致） */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/** 抓取并解析单帖评论；非 cjx8 帖或命中 WAF 时返回空数组 */
export async function fetchCjx8Comments(
  postUrl: string,
  postPublishedAt?: string
): Promise<ParsedComment[]> {
  const url = String(postUrl ?? "").trim();
  if (!isCjx8PostUrl(url)) return [];
  assertPublicUrl(url);

  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return [];

  const html = (await res.text()).slice(0, MAX_HTML_CHARS);
  if (looksWaf(html, res.status)) return [];
  return parseComments(html, { postPublishedAt });
}

/** 抓取 + 去重落库，返回新增条数 */
export async function syncCjx8Comments(
  postId: number,
  postUrl: string,
  postPublishedAt?: string
): Promise<number> {
  if (!postId) return 0;
  const list = await fetchCjx8Comments(postUrl, postPublishedAt);
  return saveUpstreamComments(postId, CJX8_COMMENT_SOURCE, list);
}
