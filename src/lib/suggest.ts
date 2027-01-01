/**
 * 搜索建议（DB 侧）：取语料 → 纯函数排序（见 suggest-core.ts）→ 返回建议。
 * 换 PG / Meilisearch 时只需要改这里的取数。
 */

import { cached } from "./cache";
import { all, getStore, one, runNoCache } from "./db";
import { stamp } from "./format";
import { tokenize } from "./fts";
import { rateLimit } from "./ratelimit";
import {
  buildTermDictionary,
  collectPostText,
  MAX_SUGGEST_INPUT,
  rankSuggestions,
  type Suggestion,
} from "./suggest-core";

export type { Suggestion };

const DICT_TTL_MS = 10 * 60_000;
// 语料 = 标题 + 正文，单篇正文截 800 字：5000 篇全量太重，取最新 2000 篇足够覆盖常用词
const DICT_MAX_POSTS = 2000;
/** hits=1 的刚注入词不直接进全站默认联想，避免单个搜索污染热门词池 */
const MIN_POPULAR_HITS = 2;

type DictCache = { builtAt: number; postCount: number; terms: Map<string, number> };

const g = globalThis as unknown as {
  __zhxbSuggestDict?: DictCache;
  __zhxbQuerySeen?: Map<string, number>;
};

/** 词频词典（标题 + 正文语料）：缓存 10 分钟，或新增 50 条以上就重建 */
async function termDictionary(): Promise<Map<string, number>> {
  // MAX(id) 而非 COUNT(*)：id 是 INTEGER PRIMARY KEY，MAX 走 rowid O(1)，
  // COUNT(*) 在 50 万行上是全表/全索引扫描（~数百 ms）且每个 /api/suggest 请求
  // 都要执行一次。
  // id 单调递增，MAX(id) 前进 ≥50 等价于新增 ≥50 条；删除（demo-purge 极低频）
  // 会让 MAX(id) 不降、低估新增量，偏差只影响词典重建时机，不影响正确性。

  const countRow = await one<{ c: number }>("SELECT COALESCE(MAX(id), 0) AS c FROM posts");
  const postCount = Number(countRow?.c ?? 0);
  const cachedDict = g.__zhxbSuggestDict;
  const fresh =
    cachedDict &&
    Date.now() - cachedDict.builtAt < DICT_TTL_MS &&
    Math.abs(cachedDict.postCount - postCount) < 50;

  if (fresh) return cachedDict.terms;

  const rows = await all<{ title: string; content: string }>(
    "SELECT title, content FROM posts ORDER BY id DESC LIMIT ?",
    [DICT_MAX_POSTS]
  );
  const terms = buildTermDictionary(rows.map(collectPostText));
  g.__zhxbSuggestDict = { builtAt: Date.now(), postCount, terms };
  return terms;
}

// posts.platform 无索引，逐字联想每次跑一遍全表 DISTINCT 太重。
// 名称集合变化靠写路径 invalidateReadCache() 失效，TTL 只作漏失效/异常路径的兜底。
async function suggestNames(): Promise<string[]> {
  return cached("suggest:names", 60_000, async () => {
    // posts 分支必须带 status = 'published'：与部分索引 idx_posts_platform 的 WHERE
    // （status = 'published' AND platform <> ''）呼应，规划器才能改走覆盖索引部分扫描
    // （生产实测旧计划 SCAN posts，新计划 SEARCH posts USING COVERING INDEX idx_posts_platform）。
    // 语义上联想只应来自前台可见的已发布帖，草稿/回收站里的平台名本就不该进下拉。
    const rows = await all<{ name: string }>(
      `SELECT name FROM channels WHERE is_active = 1
       UNION
       SELECT DISTINCT platform FROM posts WHERE platform <> '' AND status = 'published'
       LIMIT 60`
    );
    return rows.map((row) => row.name).filter(Boolean);
  });
}

/**
 * 记录一次真实搜索（同词 60s 内只写一次，避免分页/刷新刷量）。
 * ip 只允许来自 clientIpFromHeaders 或默认值，避免伪造头换桶绕过限流。
 */
export async function recordSearchQuery(input: string, ip = "local"): Promise<void> {
  const q = String(input ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_SUGGEST_INPUT);
  if (!q || !tokenize(q).length) return;

  const now = Date.now();
  const seen = g.__zhxbQuerySeen ?? new Map<string, number>();
  g.__zhxbQuerySeen = seen;
  const key = q.toLowerCase();
  if (now - (seen.get(key) ?? 0) < 60_000) return;

  // 同词去重只挡重复词；换词连刷仍会污染热门词池，按 IP 再限一道（8 次/60s）
  if (!rateLimit(`search:${ip}`, 8, 60_000).ok) return;

  // 只有真正放行的词才占到去重槽：被限流拒绝的词不能挡住其他 IP 搜同一个合法词
  if (seen.size > 2000) seen.clear();
  seen.set(key, now);

  // 搜索记账不改帖子内容：走 runNoCache，否则每次搜索首页都会把列表/频道/排行的读缓存全部清空
  await runNoCache(
    `INSERT INTO search_queries (q, hits, last_at) VALUES (?, 1, ?)
     ON CONFLICT(q) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at`,
    [q, stamp()]
  );
}

/** 启动时预热词典，避免第一次联想请求承担建表耗时 */
export async function warmSuggest(): Promise<void> {
  try {
    await termDictionary();
  } catch {
    /* 预热失败没关系，下次请求会重试 */
  }
}

export async function suggest(input: string, limit = 8): Promise<Suggestion[]> {
  await getStore(); // 冷启动时库是懒加载的
  const [popular, terms, names] = await Promise.all([
    all<{ q: string; hits: number }>(
      "SELECT q, hits FROM search_queries WHERE hits >= ? ORDER BY hits DESC, last_at DESC LIMIT 60",
      [MIN_POPULAR_HITS]
    ),
    termDictionary(),
    suggestNames(),
  ]);
  return rankSuggestions(input, { terms, popular, names, limit });
}

/** 测试/运维用：清掉内存缓存 */
export function clearSuggestCache() {
  g.__zhxbSuggestDict = undefined;
  g.__zhxbQuerySeen = undefined;
}
