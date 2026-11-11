/**
 * 展示层的「展开 / 变现」纯函数：无 IO、无框架依赖，便于单测。
 *
 * 上游聚合站的列表 tooltip 是站方截断快照，尾部常带「...展开 / …展开」这类控件文案，
 * 它被当正文入库后既不是内容也不是可点控件。展示层做两件事：
 * 1) 剥掉占位文案，不让「假按钮」留在正文里；
 * 2) 把「展开」变成真正可点击、且走 /go/{id} 归因（可赚佣金）的链接。
 * 转链本身仍只发生在入库/离线回填侧，渲染期不发起任何外部请求。
 */

/** 只匹配行尾：正文中间出现「展开」是正常语义，不能误删 */
const EXPAND_TAIL_RE = /(?:…|\.{2,}|[.…]{2,})\s*(?:展开(?:全文)?|查看全文|查看全部)\s*$/;

/**
 * 截断快照只认「尾部省略号 / 尾部展开控件文案」。
 * 「网页链接」「[图]」在详情正文里是保留下来的锚文本（src/lib/detail-html.ts），
 * 无锚定地当成占位符会把完整正文误判成快照，进而被更短的详情覆盖。
 */
const SNAPSHOT_TAIL_RE =
  /(?:…|\.{2,}|[.…]{2,})\s*(?:展开(?:全文)?|查看全文|查看全部)\s*$|\.{2,}\s*$|…\s*$/;

export type PostCtaLink = {
  id: number;
  label?: string;
  target_url?: string;
  is_broken?: number | boolean;
  provider?: string;
};

/** 剥掉任意行的尾部「...展开」占位；整行只剩占位时删掉该行 */
export function stripExpandPlaceholder(input: string): string {
  const text = String(input ?? "");
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimEnd();
    if (EXPAND_TAIL_RE.test(trimmed)) {
      const cleaned = trimmed
        .replace(EXPAND_TAIL_RE, "")
        .replace(/[.…\s]+$/, "")
        .trimEnd();
      if (cleaned) lines.push(cleaned);
      continue;
    }
    lines.push(line);
  }
  return lines.join("\n").trimEnd();
}

/** tooltip 截断快照：尾部占位符或省略号，详情页正文应优先覆盖它 */
export function isTruncatedSnapshot(input: string): boolean {
  return SNAPSHOT_TAIL_RE.test(String(input ?? ""));
}

/**
 * 详情页可展示的链接：getPost 已按 provider <> '' 优先排序，
 * 这里只做合法性过滤与条数上限，避免把整张原文链接表堆到页面上。
 */
export function monetizedLinks<T extends PostCtaLink>(
  links: readonly T[] | undefined,
  limit = 3
): T[] {
  if (!Array.isArray(links) || limit <= 0) return [];
  return links.filter((link) => Number.isInteger(link.id) && link.id > 0).slice(0, limit);
}

/**
 * 「展开全文」链接目标：只走站内 /go/{id}（带点击归因、白名单与 robots 屏蔽），
 * 没有 post_links 行时返回 null —— 不直连外链，避免绕过 /go 的安全闸门。
 */
export function expandTarget<T extends PostCtaLink>(
  links: readonly T[] | undefined,
  content: string
): { href: string; truncated: boolean } | null {
  const first = monetizedLinks(links, 1)[0];
  if (!first) return null;
  return { href: `/go/${first.id}`, truncated: isTruncatedSnapshot(content) };
}
