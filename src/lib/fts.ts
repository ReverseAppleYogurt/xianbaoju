/**
 * 全文检索（FTS4 + 中文单字分词 + BM25 排序）
 *
 * 为什么不是 FTS5：sql.js 官方 wasm 只编译了 FTS3/FTS4，`CREATE VIRTUAL TABLE ... USING fts5`
 * 会报 `no such module: fts5`（本机 sql.js 1.13.0 / SQLite 3.49.1 实测）。
 *
 * 中文怎么写进 FTS4：simple 分词器把连续的汉字当成一个 token，导致「线报」搜不到
 * 「线报酷最新线报」。所以入库前把每个汉字拆成单字 token（空格分隔），查询时把关键词也
 * 拆成单字并用短语匹配（`"线 报"`），靠位置信息复现「子串检索」，同时天然支持
 * 「京东 好价」这种多词 AND。
 *
 * 排序：FTS4 没有 bm25()。用 `matchinfo(t,'pcnalx')` 取到命中数/文档长度/文档频率，
 * 在 JS 里按 BM25 计算，并通过自定义 SQL 函数 `fts_rank()` 交给 SQL 排序。
 *
 * 两个实测过的反直觉点（别再试错）：
 *
 * 1. FTS4 的列限定语法只对**裸 token** 生效：`title:京` 正常（670 条），
 *    但 `title:"京 东"` / `title : "京 东"` 会**静默返回 0 命中**（不报错），
 *    FTS5 的 `{title}:"..."` 同样返回 0。所以要按列检索只能拆成
 *    `title:京 AND title:东`（丢掉了相邻性）。本项目最终没用列限定：
 *    `FTS_WEIGHTS` 的 8:1 已经足够标题优先 —— 全库只有 8 条标题含「线报」，
 *    它们本来就排在前 6 位（第 7 位起才是「正文里提到线报」的帖子），
 *    把 title 权重加大到 400 对前 200 名毫无影响。搜「京东」更是前 200 名全含词。
 * 2. 慢的从来不是这里的 JS 回调：9534 行全算一遍 BM25 只要 63ms。
 *    真正的坑在调用侧的 CTE 被内联（详见 queries.ts 的 `FTS_HITS_CTE`）。
 */

import type { Database } from "sql.js";

/** 列权重：标题 > 平台 > 正文（正文多是来源模板与抓取时间，权重给低） */
export const FTS_WEIGHTS = [8, 4, 1] as const; // title, platform, content

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
// 只把 [a-z0-9] 当词字符：`u.jd.com` 拆成 u/jd/com，搜 `jd` 才命中；索引与查询用同一规则，
// 所以 `29.9` 这类价格在两侧都变成 `29`+`9`，短语匹配仍然成立。
const ASCII_WORD_RE = /[a-z0-9]/;
/** 词组切分：空白与常见中英文标点；把它们当分隔符，避免被 FTS 语法特殊字符干扰 */
// 注意：这里不切 ASCII 的「.」，否则 `29.9` 会变成 `29* AND 9*`（召回过宽）；
// 保留在词组里交给 tokenize 处理，会得到短语 `"29 9"`，与索引侧一致。
const PHRASE_SPLIT_RE = /[\s,，。、;；:：!！?？|/\\()（）[\]【】{}<>《》"'“”‘’~～`^*#@&%$=+]+/;

/** 归一化为 token 序列：汉字逐字，连续的英文数字合成一个词 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let buf = "";
  for (const ch of String(text ?? "").toLowerCase()) {
    if (CJK_RE.test(ch)) {
      if (buf) {
        out.push(buf);
        buf = "";
      }
      out.push(ch);
    } else if (ASCII_WORD_RE.test(ch)) {
      buf += ch;
    } else if (buf) {
      out.push(buf);
      buf = "";
    }
  }
  if (buf) out.push(buf);
  return out;
}

/** 入库用的索引串 */
export function tokenizeForIndex(text: string): string {
  return tokenize(text).join(" ");
}

/**
 * 用户输入 → FTS4 MATCH 表达式。
 * 「京东 好价」→ `"京 东" AND "好 价"`；纯符号输入返回 null（调用方回退 LIKE）。
 */
export function buildMatchQuery(input: string): string | null {
  const phrases: string[] = [];
  for (const part of String(input ?? "")
    .trim()
    .slice(0, 200)
    .split(PHRASE_SPLIT_RE)) {
    const tokens = tokenize(part);
    if (!tokens.length) continue;
    if (tokens.length === 1 && !CJK_RE.test(tokens[0])) {
      // 纯英文/数字：用前缀匹配，`jd` 也能命中 jd618 / u.jd.com，贴近旧的 LIKE 语义
      phrases.push(`${tokens[0]}*`);
    } else {
      // 单字也走短语形式，避免 FTS 把裸 token 当成语法
      phrases.push(`"${tokens.join(" ")}"`);
    }
    if (phrases.length >= 8) break; // 关键词太多没有意义，顺便防滥用
  }
  return phrases.length ? phrases.join(" AND ") : null;
}

/**
 * 高亮词表：把查询按同一套分组规则拆成「原文片段」（不拆字，保留原样）。
 * 「红包 淘宝」→ ['红包','淘宝']，`29.9` → ['29.9']；长词排前面，便于优先匹配。
 */
export function extractTerms(input: string): string[] {
  const terms: string[] = [];
  for (const part of String(input ?? "")
    .trim()
    .slice(0, 200)
    .split(PHRASE_SPLIT_RE)) {
    const term = part.trim();
    if (!term || !tokenize(term).length) continue;
    if (!terms.includes(term)) terms.push(term);
    if (terms.length >= 8) break;
  }
  return terms.sort((a, b) => b.length - a.length);
}

/**
 * 切成「命中 / 未命中」片段供高亮渲染：大小写不敏感、长词优先、片段互不重叠。
 * 返回结构可直接 map 成 <mark>，不需要 dangerouslySetInnerHTML。
 */
// 注意：splitByTerms() 已挪到 lib/terms.ts（纯前端高亮用）。
// 若在此处 re-export，fts 会被客户端组件间接引用，把 bm25 / FTS 逻辑整块拖进浏览器包。

/** `matchinfo(...,'pcnalx')` 的 blob → uint32 数组（wasm 是小端，与 DataView 一致） */
export function parseMatchinfo(blob: unknown): number[] {
  if (!blob) return [];
  const bytes =
    blob instanceof Uint8Array ? blob : blob instanceof ArrayBuffer ? new Uint8Array(blob) : null;
  if (!bytes || bytes.byteLength % 4 !== 0) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ints: number[] = [];
  for (let i = 0; i < bytes.byteLength / 4; i++) ints.push(view.getUint32(i * 4, true));
  return ints;
}

const K1 = 1.2;
const B = 0.75;

/**
 * BM25（多列加权）。
 * 布局：p, c, n, a[c], l[c], x[3 * p * c]   （x：本行命中数 / 全库命中数 / 含该词文档数）
 */
export function bm25(ints: number[], weights: readonly number[] = FTS_WEIGHTS): number {
  if (ints.length < 4) return 0;
  const phrases = ints[0];
  const cols = ints[1];
  const rows = ints[2];
  if (!phrases || !cols || !rows) return 0;

  const avgOffset = 3;
  const lenOffset = avgOffset + cols;
  const xOffset = lenOffset + cols;
  if (ints.length < xOffset + 3 * phrases * cols) return 0;

  let score = 0;
  for (let p = 0; p < phrases; p++) {
    for (let c = 0; c < cols; c++) {
      const base = xOffset + (p * cols + c) * 3;
      const hits = ints[base];
      if (!hits) continue;
      const docsWith = ints[base + 2];
      const avgLen = ints[avgOffset + c] || 0;
      const docLen = ints[lenOffset + c] || 0;
      const weight = weights[c] ?? 1;
      if (!weight) continue;

      const idf = Math.log(1 + (rows - docsWith + 0.5) / (docsWith + 0.5));
      const norm = avgLen > 0 ? docLen / avgLen : 1;
      const tf = (hits * (K1 + 1)) / (hits + K1 * (1 - B + B * norm));
      score += weight * idf * tf;
    }
  }
  return score;
}

/** 分词/权重规则版本：改动 tokenize 或列结构时 +1，启动时自动重建索引 */
const FTS_VERSION = "2";

/** 索引 DDL：虚表 + 三个触发器（应用层的所有写入路径都会被覆盖，包括渲染期直写的 SQL） */
export const FTS_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts4(title, platform, content, tokenize=simple);

CREATE TRIGGER IF NOT EXISTS posts_fts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts(docid, title, platform, content)
  VALUES (new.id, cjk_tokens(new.title), cjk_tokens(new.platform), cjk_tokens(new.content));
END;

CREATE TRIGGER IF NOT EXISTS posts_fts_au AFTER UPDATE OF title, content, platform ON posts BEGIN
  DELETE FROM posts_fts WHERE docid = old.id;
  INSERT INTO posts_fts(docid, title, platform, content)
  VALUES (new.id, cjk_tokens(new.title), cjk_tokens(new.platform), cjk_tokens(new.content));
END;

CREATE TRIGGER IF NOT EXISTS posts_fts_ad AFTER DELETE ON posts BEGIN
  DELETE FROM posts_fts WHERE docid = old.id;
END;
`;

/** 全量重建索引（首启/升级/索引与数据不一致时） */
export function rebuildFts(db: Database): number {
  db.run("DELETE FROM posts_fts");
  db.run(`
    INSERT INTO posts_fts(docid, title, platform, content)
    SELECT id, cjk_tokens(title), cjk_tokens(platform), cjk_tokens(content) FROM posts
  `);
  return Number(db.exec("SELECT COUNT(*) FROM posts_fts")[0]?.values?.[0]?.[0] ?? 0);
}

// 状态挂在 globalThis 上：dev（Turbopack）与生产（standalone）会把 lib 打进多个 chunk，
// 模块级变量在不同 chunk 里是不同副本，写成模块变量会导致「索引建好了但查询侧以为没建」。
const ftsState = globalThis as unknown as { __zhxbFtsReady?: boolean };

export function setFtsReady(ready: boolean) {
  ftsState.__zhxbFtsReady = ready;
}

/** 索引是否可用（不可用时检索与去重回退到 LIKE / 最近标题扫描） */
export function isFtsReady(): boolean {
  return ftsState.__zhxbFtsReady === true;
}

/**
 * 注册 SQL 侧函数（cjk_tokens / fts_rank）。
 *
 * sql.js 的 `db.export()` 内部是「关库 → 读文件 → 重开库」，自定义函数会全部丢失，
 * 所以每次落盘之后都要重新注册一次，否则触发器里的 cjk_tokens() 和检索用的 fts_rank()
 * 都会变成 `no such function`。
 */
export function registerFtsFunctions(db: Database) {
  db.create_function("cjk_tokens", (text: unknown) => tokenizeForIndex(String(text ?? "")));
  db.create_function("fts_rank", (blob: unknown, w0: unknown, w1: unknown, w2: unknown) => {
    const weights = [Number(w0), Number(w1), Number(w2)];
    return bm25(parseMatchinfo(blob), weights);
  });
}

/**
 * 建索引（虚表 + 触发器）并按需重建。
 * 必须在任何 posts 写入之前调用：触发器依赖 cjk_tokens()，缺函数会写入失败。
 */
export function installFts(db: Database): boolean {
  registerFtsFunctions(db);

  try {
    db.run(FTS_SCHEMA_SQL);
    const row = db.exec(
      "SELECT (SELECT COUNT(*) FROM posts) AS posts, (SELECT COUNT(*) FROM posts_fts) AS fts"
    )[0]?.values?.[0];
    const posts = Number(row?.[0] ?? 0);
    const indexed = Number(row?.[1] ?? 0);

    // 分词规则变了必须重建：否则老索引里还是旧 token
    const stored = db.exec("SELECT v FROM channels_meta WHERE k = 'fts_version'")[0]
      ?.values?.[0]?.[0];
    const version = String(stored ?? "");

    if (posts !== indexed || version !== FTS_VERSION) {
      const n = rebuildFts(db);
      db.run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES ('fts_version', ?)", [
        FTS_VERSION,
      ]);
      console.log(
        `[fts] 索引重建完成：${n} 条（此前 ${indexed} / 数据 ${posts} / 版本 ${version || "无"}→${FTS_VERSION}）`
      );
    }
    setFtsReady(true);
    return true;
  } catch (err) {
    setFtsReady(false);
    console.error("[fts] 索引不可用，检索回退 LIKE：", err);
    return false;
  }
}
