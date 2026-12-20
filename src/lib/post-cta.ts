/**
 * 展示层的「展开 / 变现」纯函数：无 IO、不发网络请求，便于单测。
 *
 * 依赖边界：`partitionCtaLinks` 经 shop-link.ts 间接依赖 jd-union.ts（node:crypto / node:net），
 * 因此本模块只能从服务端（page.tsx / scripts / 测试）引用，不能进 "use client" 或 edge 侧。
 *
 * 上游聚合站的列表 tooltip 是站方截断快照，尾部常带「...展开 / …展开」这类控件文案，
 * 它被当正文入库后既不是内容也不是可点控件。展示层做两件事：
 * 1) 剥掉占位文案，不让「假按钮」留在正文里；
 * 2) 把「展开」变成真正可点击、且走 /go/{id} 归因（可赚佣金）的链接。
 * 转链本身仍只发生在入库/离线回填侧，渲染期不发起任何外部请求。
 */

import { isMonetizableTarget } from "./shop-link.ts";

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
 * 把详情页链接分成「可结算主 CTA」与「原文/来源」两类，保持入参顺序。
 * 主 CTA 只认 provider 非空或商品落地页；聚合站/微博/上游短链进 source，由页面降级成小字。
 */
export function partitionCtaLinks<T extends PostCtaLink>(
  links: readonly T[] | undefined,
  limit = 3
): { primary: T[]; source: T[] } {
  const valid = Array.isArray(links) ? links.filter((l) => Number.isInteger(l.id) && l.id > 0) : [];
  const primary: T[] = [];
  const source: T[] = [];
  for (const link of valid) {
    if (isMonetizableTarget(link.target_url ?? "", link.provider)) {
      if (primary.length < limit) primary.push(link);
    } else if (source.length < limit) {
      source.push(link);
    }
  }
  return { primary, source };
}

/**
 * 按用户可见文案去重：同一 provider + 同一展示文案只保留排序最前一条，保持原顺序且不修改入参。
 *
 * 判据是「用户可见文案重复才算重复」，不是 URL 重复：不同 target_url 不因 URL 去重而丢变现机会
 * （v0.9.24 起多条可变现转链入口是有意设计，同文案的多条推广链保留首条即可，不同文案仍全部保留）。
 * key = `${provider ?? ""}\u0000${normalizedLabel}`；normalizedLabel = String(label ?? "").trim()。
 * label 为空时回退用 `url:${target_url ?? ""}` 作 key，避免把不同无文案链接误合并成一条。
 */
export function dedupeCtaByLabel<T extends PostCtaLink>(links: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const link of links) {
    const normalizedLabel = String(link.label ?? "").trim();
    const labelKey = normalizedLabel || `url:${link.target_url ?? ""}`;
    const key = `${link.provider ?? ""}\u0000${labelKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(link);
  }
  return result;
}

/**
 * 详情页 CTA 是否显示「推广」标签：只有 provider 非空（我方生成的联盟推广链）才算推广；
 * 干净商品落地页虽可作主 CTA，但没有我方推广参数，不能标「推广」。
 */
export function shouldShowPromotionTag(provider?: string | null): boolean {
  return typeof provider === "string" && provider.trim().length > 0;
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
