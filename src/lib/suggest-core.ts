/**
 * 搜索建议的纯函数部分（不碰 DB，便于单测）。
 *
 * 三路召回按可信度加权：
 *   1. 真实搜索词（search_queries，按 hits 排序）—— 最准，但要攒量
 *   2. 标题词频词典（从现有标题里抽 2–4 字中文词 + 英文词）—— 冷启动就有内容
 *   3. 频道名 / 平台名（京东、淘宝、拼多多…）—— 永远值得建议
 */

export type Suggestion = { text: string; kind: "query" | "term" | "name"; score: number };

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_WORD_RE = /[a-z][a-z0-9]{1,15}/g;

export const MAX_SUGGEST_INPUT = 40;
/** 单篇参与挖词的正文上限：正文越长边际收益越低，截断控制建表耗时 */
export const POST_TEXT_LIMIT = 800;

/**
 * 词频门槛。语料含正文后候选词量大增，门槛也相应抬高：
 * 实测 1353 篇（正文截 800 字）下 cjk2=8/cjk3=6/cjk4=4 → 词典 2498 词、构建约 250ms，
 * 「红包」「券后」「会员等级」这类真词都能进，碎片大多被挡住。
 */
const MIN_COUNT = { latin: 2, cjk2: 8, cjk3: 6, cjk4: 4 } as const;

/** 采集模板行（「来源：xx」「抓取时间：xx」）不参与挖词，否则「来源」「抓取」会变成高频词 */
const TEMPLATE_LINE_RE = /^(?:来源|抓取时间)\s*[:：].*$/gm;

/** URL / 文件后缀这类噪声词，命中就直接丢弃 */
const NOISE_TERMS = new Set([
  "http",
  "https",
  "www",
  "com",
  "cn",
  "net",
  "org",
  "html",
  "htm",
  "php",
  "jpg",
  "png",
  "webp",
  "gif",
  "utm",
]);

/** 一条线报参与挖词的文本：标题 + 正文（去掉来源/抓取时间模板行，正文截断） */
export function collectPostText(post: { title?: string | null; content?: string | null }): string {
  const body = String(post.content ?? "")
    .replace(TEMPLATE_LINE_RE, " ")
    .slice(0, POST_TEXT_LIMIT);
  return `${post.title ?? ""} ${body}`;
}

/** 从文本里统计候选词：中文 2/3/4 字 n-gram + 英文词 */
export function buildTermDictionary(texts: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (term: string) => counts.set(term, (counts.get(term) ?? 0) + 1);

  for (const text of texts) {
    const lower = String(text ?? "").toLowerCase();
    for (const run of lower.match(CJK_RUN_RE) ?? []) {
      const chars = [...run];
      for (let len = 2; len <= 4; len++) {
        for (let i = 0; i + len <= chars.length; i++) bump(chars.slice(i, i + len).join(""));
      }
    }
    for (const word of lower.match(LATIN_WORD_RE) ?? []) {
      if (!NOISE_TERMS.has(word)) bump(word);
    }
  }

  const kept = new Map<string, number>();
  for (const [term, n] of counts) {
    const min = /^[a-z]/.test(term)
      ? MIN_COUNT.latin
      : term.length === 2
        ? MIN_COUNT.cjk2
        : term.length === 3
          ? MIN_COUNT.cjk3
          : MIN_COUNT.cjk4;
    if (n >= min) kept.set(term, n);
  }

  // 碎片吸收：若某个短词的出现次数全部被「以它开头的更长词」解释，
  // 说明它是长词的前缀碎片（「红果短」+「红果短剧」同频），只留长词。
  for (const [term, n] of Array.from(kept)) {
    if (term.length > 3 || /^[a-z]/.test(term)) continue;
    for (const [other, m] of kept) {
      if (other.length > term.length && m >= n && other.startsWith(term)) {
        kept.delete(term);
        break;
      }
    }
  }
  return kept;
}

/** 打分排序：真实搜索词 > 频道/平台名 > 标题词频；前缀命中优先于包含命中 */
export function rankSuggestions(
  input: string,
  sources: {
    terms: Map<string, number>;
    popular: { q: string; hits: number }[];
    names: string[];
    limit?: number;
  }
): Suggestion[] {
  const limit = sources.limit ?? 8;
  const q = String(input ?? "")
    .trim()
    .toLowerCase()
    .slice(0, MAX_SUGGEST_INPUT);

  // 空输入：直接给热门搜索
  if (!q) {
    return sources.popular
      .filter((row) => row.q)
      .slice(0, limit)
      .map((row) => ({ text: row.q, kind: "query" as const, score: row.hits }));
  }

  const best = new Map<string, Suggestion>();
  const offer = (text: string, kind: Suggestion["kind"], score: number) => {
    const key = text.toLowerCase();
    if (!text || key === q) return;
    const prev = best.get(key);
    if (!prev || prev.score < score) best.set(key, { text, kind, score });
  };

  for (const row of sources.popular) {
    const text = row.q;
    if (!text) continue;
    const lower = text.toLowerCase();
    const score = lower.startsWith(q)
      ? 1000 + Math.min(row.hits, 200)
      : lower.includes(q)
        ? 500
        : 0;
    if (score) offer(text, "query", score);
  }

  for (const name of sources.names) {
    if (name.toLowerCase().startsWith(q)) offer(name, "name", 600);
  }

  // 词表只认前缀：n-gram 的「包含」命中经常是跨词的碎片（搜「红包」冒出「元红包」「的红包」），
  // 只有真实搜索词才做包含匹配（那是用户自己搜过的完整词）。
  for (const [term, n] of sources.terms) {
    if (term.startsWith(q)) offer(term, "term", 450 + Math.min(n, 200));
  }

  return Array.from(best.values())
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length)
    .slice(0, limit);
}
