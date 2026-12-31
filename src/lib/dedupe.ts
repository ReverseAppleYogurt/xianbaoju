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

const PRICE_NUM_RE = /\d+(?:\.\d+)?/g;

/** 提取标题里的数字集合（价格/数量模式），用于「只有标题」时的同款区分 */
function titleNumbers(text: string): Set<string> {
  const set = new Set<string>();
  for (const m of text.matchAll(PRICE_NUM_RE)) set.add(m[0]);
  return set;
}

export type PreparedTitle = { grams: Set<string>; numbers: Set<string> };

/** 预处理标题：grams 为归一化后三元组，numbers 为原始标题（去 URL 前）里的数字集合 */
export function prepareTitle(text: string): PreparedTitle {
  return { grams: trigrams(text), numbers: titleNumbers(text) };
}

export function similarityPrepared(a: PreparedTitle, b: PreparedTitle): number {
  const A = a.grams;
  const B = b.grams;
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export function similarity(a: string, b: string): number {
  return similarityPrepared(prepareTitle(a), prepareTitle(b));
}

/** 价格闸门：任一侧为空放行；两侧都有价且相对差 > 15% 视为同款不同价 */
export function priceMismatch(a?: number | null, b?: number | null): boolean {
  if (a == null || b == null) return false;
  return Math.abs(a - b) / Math.max(a, b) > 0.15;
}

export type DuplicateCandidate = { id: number; title: string; price?: number | null };

/**
 * 重复评分：价格闸门/标题数字闸门任一否决返回 null，否则返回三元组 Jaccard 相似度。
 * 数字闸门是不对称的：只有 target（a）本身带数字、且候选也带数字且两集合不相交才否决。
 */
export function duplicateScore(
  a: PreparedTitle,
  b: PreparedTitle,
  priceA?: number | null,
  priceB?: number | null
): number | null {
  if (priceMismatch(priceA, priceB)) return null;
  if (a.numbers.size > 0 && b.numbers.size > 0) {
    let shared = false;
    for (const n of a.numbers) {
      if (b.numbers.has(n)) {
        shared = true;
        break;
      }
    }
    if (!shared) return null;
  }
  return similarityPrepared(a, b);
}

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
  const target = prepareTitle(title);
  const currentPrice = current?.price ?? null;
  let best: { id: number; title: string; score: number } | null = null;
  for (const item of recent) {
    const score = duplicateScore(
      target,
      prepareTitle(item.title),
      currentPrice,
      item.price ?? null
    );
    if (score !== null && score >= threshold && (!best || score > best.score)) {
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
