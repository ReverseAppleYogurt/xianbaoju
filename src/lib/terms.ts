/**
 * 前端专用的关键词切分（只用于高亮）。
 *
 * 切分规则与 `lib/fts` 的 `extractTerms` 保持一致，但不依赖那个模块：
 * `lib/fts` 里有 bm25 / FTS 索引等纯服务端逻辑，被客户端组件 import 会把
 * 284 行的服务端代码整块拖进浏览器包。这里只保留「把查询串切成看得见的片段」。
 */

/** 词组切分：空白与常见中英文标点都当分隔符（不切 ASCII 的「.」，`29.9` 保持完整） */
const SPLIT_RE = /[\s,，。、;；:：!！?？|/\\()（）[\]【】{}<>《》"'“”‘’~～`^*#@&%$=+]+/;

/** 至少含一个「词字符」（汉字/假名/谚文/英数）才算有效词，纯符号直接丢 */
const HAS_WORD_RE = /[a-z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/i;

/** 单个英文字母或数字做高亮噪音太大（会命中满屏），直接跳过 */
const SINGLE_ASCII_RE = /^[a-z0-9]$/i;

/** 最多返回 8 个词，长词排前面便于优先命中 */
const MAX_TERMS = 8;

export function extractTerms(input: string): string[] {
  const terms: string[] = [];
  const source = String(input ?? "")
    .trim()
    .slice(0, 200);
  if (!source) return terms;

  for (const part of source.split(SPLIT_RE)) {
    const term = part.trim();
    if (!term) continue;
    if (!HAS_WORD_RE.test(term)) continue;
    if (SINGLE_ASCII_RE.test(term)) continue;
    if (terms.includes(term)) continue;
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }

  return terms.sort((a, b) => b.length - a.length);
}

/**
 * 把文本按命中词切成片段，供 `<mark>` 渲染。
 * 原实现在 `lib/fts`（服务端模块，含 bm25 / FTS 索引），被 highlight.tsx 引用会把整块拖进客户端包，
 * 因此挪到这里；`lib/fts` 保留同名 re-export 以免破坏既有调用方与单测。
 */
export function splitByTerms(text: string, terms: string[]): { text: string; hit: boolean }[] {
  const source = String(text ?? "");
  if (!source || !terms.length) return [{ text: source, hit: false }];

  const lower = source.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (!needle) continue;
    let from = 0;
    while (from + needle.length <= lower.length) {
      const at = lower.indexOf(needle, from);
      if (at === -1) break;
      const end = at + needle.length;
      if (!ranges.some(([s, e]) => at < e && end > s)) ranges.push([at, end]);
      from = end;
    }
  }
  if (!ranges.length) return [{ text: source, hit: false }];

  ranges.sort((a, b) => a[0] - b[0]);
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push({ text: source.slice(cursor, start), hit: false });
    parts.push({ text: source.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < source.length) parts.push({ text: source.slice(cursor), hit: false });
  return parts;
}
