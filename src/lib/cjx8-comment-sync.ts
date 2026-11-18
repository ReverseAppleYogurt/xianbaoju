import {
  CJX8_COMMENT_SOURCE,
  isCjx8PostUrl,
  looksWaf,
  parseComments,
  type ParsedComment,
} from "./cjx8-comments.ts";
import { saveUpstreamComments } from "./upstream-comments.ts";
import { assertPublicUrlDeep } from "./ssrf.ts";

/**
 * cjx8（超级线报）详情页评论同步。
 *
 * 与线报酷（news.ixbk.net）的区别：cjx8 的帖子走官方 OpenAPI 入库，接口不返回评论，
 * 只有帖子页 `/post/<id>` 的 HTML 里有 `.comment-item`。因此评论必须在入库后单独回访一次。
 *
 * 边界：
 * - 只认 `http(s)://cjx8.com/post/<digits>`，其它 URL 一律不发请求（避免把用户可控的
 *   source_url 变成 SSRF 入口）；入口与每一跳都走 `assertPublicUrlDeep` 做协议/内网/DNS 复查；
 * - 重定向用 `redirect:"manual"` 逐跳复查，只允许 cjx8.com（含 www）同域跳转，
 *   禁止跟随到内网/元数据地址或跨域站点（2026-11-16 扫描 M1 修复）；
 * - 单帖 8 秒超时、页面截断 512KB：评论区在首屏，没必要把整页读进内存；
 * - WAF/人机校验页直接当作「没有评论」返回，不重试也不报错（重试只会更快被封）；
 * - 安全校验失败/超跳数抛给调用方降级（实时入库路径只记日志，不打断采集）。
 */
const FETCH_TIMEOUT_MS = 8_000;
const MAX_HTML_CHARS = 512 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** cjx8 对 bot UA 返回校验页，必须用普通浏览器 UA（与详情页抓取保持一致） */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/** 跳转目标必须仍在 cjx8.com（含 www）：评论只在帖子页有意义，跨域跟随只会扩大 SSRF 面 */
function isCjx8Host(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "cjx8.com" || host === "www.cjx8.com";
  } catch {
    return false;
  }
}

/** 抓取并解析单帖评论；非 cjx8 帖或命中 WAF 时返回空数组 */
export async function fetchCjx8Comments(
  postUrl: string,
  postPublishedAt?: string,
  /** 仅用于回归测试注入桩；生产调用走全局 fetch（与 fetchers.ts 的 fetchText 一致） */
  fetchImpl: typeof fetch = fetch
): Promise<ParsedComment[]> {
  const url = String(postUrl ?? "").trim();
  if (!isCjx8PostUrl(url)) return [];
  /**
   * 全局熔断：cjx8 已就详情页 /post/<id> 请求投诉。
   * 在唯一 HTTP 出口处一处短路，实时回采与人工 backfillComments 两条路径一起失效，
   * 避免将来新增第三处调用再复发。线上设 CJX8_DETAIL_FETCH_DISABLED=1 即可秒级停死（改 env + restart，无需 rebuild）。
   * 默认不设=保持函数原有能力（测试注入 fetchImpl 的 6 个用例不受影响）。
   */
  if (process.env.CJX8_DETAIL_FETCH_DISABLED === "1") return [];
  await assertPublicUrlDeep(url, undefined, { rejectNonDefaultPort: true });

  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // redirect:"manual" 关掉底层自动跳转：默认 follow 会对每一跳放行，
    // 「源站 302 跳内网/元数据地址」就是 SSRF 绕过，必须逐跳复查。
    const res = await fetchImpl(current, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`);
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new Error(`重定向地址不合法：${location}`);
      }
      if (!isCjx8Host(next)) throw new Error(`拒绝跨域跳转到非 cjx8 域名：${next}`);
      if (hop === MAX_REDIRECTS) throw new Error("重定向超过 3 跳，已中止");
      // 每一跳都做 DNS 复查：入口是公网域名、302 指向 DNS 解析到内网的域名时，
      // 字符串层看不出来（DNS rebinding），只看入口就会把 SSRF 放过去。
      await assertPublicUrlDeep(next, undefined, { rejectNonDefaultPort: true });
      current = next;
      continue;
    }
    if (!res.ok) return [];
    const html = (await res.text()).slice(0, MAX_HTML_CHARS);
    if (looksWaf(html, res.status)) return [];
    return parseComments(html, { postPublishedAt });
  }
  throw new Error("重定向超过 3 跳，已中止");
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
