/** 轻量语义去重：归一化 + 三元组 Jaccard + 包含度 */

const PUNCT_RE = /[\s，。！？、：；""''（）【】《》,.!?:;()[\]{}<>~～|/\\+*#@&^%$_-]/g;

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(PUNCT_RE, "")
    .trim();
}

function trigrams(text: string): Set<string> {
  const s = normalize(text);
  const set = new Set<string>();
  if (s.length <= 3) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i <= s.length - 3; i++) set.add(s.slice(i, i + 3));
  return set;
}

export function similarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

const PRICE_NUM_RE = /\d+(?:\.\d+)?/g;

/** 提取标题里的数字集合（价格/数量模式），用于「只有标题」时的同款区分 */
function titleNumbers(text: string): Set<string> {
  const set = new Set<string>();
  for (const m of text.matchAll(PRICE_NUM_RE)) set.add(m[0]);
  return set;
}

export type DuplicateCandidate = { id: number; title: string; price?: number | null };

/**
 * 返回命中的相似标题（>= threshold），没有则 null。
 *
 * 判定顺序（B12）：先比价格，再做相似度 ——
 * 1. 两条都有价格且差超 15% → 视为同款不同价（往往是更好的价），不判重；
 * 2. 一边有价一边无价 → 维持现状，交给相似度（可能是同款补充信息）；
 * 3. 调用方只传标题（无 price 字段）时，退而比标题里的数字集合，
 *    两个非空集合完全不相交 → 不判重；
 * 4. 以上都放行后，才按三元组 Jaccard 相似度判重。
 */
export function findDuplicate(
  title: string,
  recent: DuplicateCandidate[],
  threshold = 0.82,
  current?: { price?: number | null; coupon?: string }
): { id: number; title: string; score: number } | null {
  const curNums = titleNumbers(title);
  let best: { id: number; title: string; score: number } | null = null;
  for (const item of recent) {
    if (current?.price != null && item.price != null) {
      const diff = Math.abs(current.price - item.price) / Math.max(current.price, item.price);
      if (diff > 0.15) continue;
    }
    if (curNums.size > 0) {
      const itemNums = titleNumbers(item.title);
      if (itemNums.size > 0 && ![...curNums].some((n) => itemNums.has(n))) continue;
    }
    const score = similarity(title, item.title);
    if (score >= threshold && (!best || score > best.score)) {
      best = { id: item.id, title: item.title, score };
    }
  }
  return best;
}

/** 价格异常：低于 1 折通常意味着引流/错价，需人工确认 */
export function priceAnomaly(price: number | null, title: string): boolean {
  if (price === null) return false;
  if (price <= 0) return false;
  return /原价\s*\d{2,}/.test(title) && price < 1;
}
