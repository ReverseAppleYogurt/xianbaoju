import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import initSqlJs, { type Database } from "sql.js";
import {
  bm25,
  buildMatchQuery,
  extractTerms,
  FTS_WEIGHTS,
  installFts,
  parseMatchinfo,
  tokenize,
} from "../src/lib/fts.ts";
// splitByTerms 已从前端不安全的 lib/fts 挪到 lib/terms
import { splitByTerms } from "../src/lib/terms.ts";

test("分词：汉字逐字、英文数字成词、标点当分隔", () => {
  assert.deepEqual(tokenize("京东jd618 抽纸24包！"), ["京", "东", "jd618", "抽", "纸", "24", "包"]);
  assert.deepEqual(tokenize("u.jd.com"), ["u", "jd", "com"]);
  assert.deepEqual(tokenize("  "), []);
});

test("查询构建：中文短语 AND、英文前缀、纯符号回退", () => {
  assert.equal(buildMatchQuery("京东"), '"京 东"');
  assert.equal(buildMatchQuery("红包 淘宝"), '"红 包" AND "淘 宝"');
  assert.equal(buildMatchQuery("jd"), "jd*");
  assert.equal(buildMatchQuery("29.9"), '"29 9"');
  assert.equal(buildMatchQuery("!!! ,，。"), null);
  assert.equal(buildMatchQuery("   "), null);
});

test("高亮词表：按同一套分组规则取原文片段", () => {
  assert.deepEqual([...extractTerms("红包 淘宝")].sort(), ["淘宝", "红包"].sort());
  assert.deepEqual(extractTerms("29.9"), ["29.9"]);
  assert.deepEqual(extractTerms("京东jd"), ["京东jd"]);
  assert.deepEqual(extractTerms("!!! ,，。"), []);
});

test("高亮切分：不重叠、保留原文、大小写不敏感", () => {
  const text = "京东JD抽纸29.9元";
  const parts = splitByTerms(text, extractTerms("京东 29.9"));
  assert.equal(parts.map((p) => p.text).join(""), text);
  assert.deepEqual(
    parts.filter((p) => p.hit).map((p) => p.text),
    ["京东", "29.9"]
  );

  // 未命中时原样返回
  assert.deepEqual(splitByTerms("淘宝签到", ["京东"]), [{ text: "淘宝签到", hit: false }]);
  // 大小写不敏感
  const latin = splitByTerms("JD618大促", ["jd"]);
  assert.equal(
    latin
      .filter((p) => p.hit)
      .map((p) => p.text)
      .join(""),
    "JD"
  );
});

test("bm25：标题命中权重高于正文命中", () => {
  // p=1, c=3, n=100, a=[10,10,50], l=[10,10,50]
  const head = [1, 3, 100, 10, 10, 50, 10, 10, 50];
  const titleHit = [...head, 1, 1, 5, 0, 0, 0, 0, 0, 0];
  const contentHit = [...head, 0, 0, 0, 0, 0, 0, 1, 1, 50];
  const t = bm25(titleHit, FTS_WEIGHTS);
  const c = bm25(contentHit, FTS_WEIGHTS);
  assert.ok(t > c, `标题得分 ${t} 应大于正文 ${c}`);
  assert.equal(bm25([], FTS_WEIGHTS), 0);
});

test("matchinfo 解析：length 前缀与小端布局", () => {
  const bytes = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual(parseMatchinfo(bytes), [1, 2]);
  assert.deepEqual(parseMatchinfo(null), []);
});

test("FTS4 索引：中文子串可检索，写入/更新/删除自动同步", async () => {
  const SQL = await initSqlJs({
    wasmBinary: Uint8Array.from(fs.readFileSync("node_modules/sql.js/dist/sql-wasm.wasm")).buffer,
  });
  const db: Database = new SQL.Database();
  db.run(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  assert.equal(installFts(db), true);

  db.run(
    `INSERT INTO posts (title, content, platform) VALUES
     ('京东京豆最高2000个', '签到就送', '京东'),
     ('淘宝超级红包 每日三次', '口令入口', '淘宝')`
  );

  const search = (q: string) => {
    const match = buildMatchQuery(q);
    if (!match) return [];
    const stmt = db.prepare(
      `SELECT p.title, fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score
       FROM posts_fts JOIN posts p ON p.id = posts_fts.docid
       WHERE posts_fts MATCH ? ORDER BY score DESC`
    );
    const rows: { title: string; score: number }[] = [];
    try {
      stmt.bind([...FTS_WEIGHTS, match]);
      while (stmt.step()) rows.push(stmt.getAsObject() as { title: string; score: number });
    } finally {
      stmt.free();
    }
    return rows;
  };

  // 子串检索（中文按单字短语匹配）与多词 AND
  assert.equal(search("京豆").length, 1);
  assert.equal(search("红包 淘宝").length, 1);
  assert.equal(search("京东 淘宝").length, 0);

  // 触发器：更新后旧词失效、新词可检索
  db.run("UPDATE posts SET title = '拼多多百亿补贴' WHERE title = '京东京豆最高2000个'");
  assert.equal(search("京豆").length, 0);
  assert.equal(search("百亿补贴").length, 1);

  // 触发器：删除同步
  db.run("DELETE FROM posts WHERE platform = '淘宝'");
  assert.equal(search("红包").length, 0);

  const counts = db.exec(
    "SELECT (SELECT COUNT(*) FROM posts) AS p, (SELECT COUNT(*) FROM posts_fts) AS f"
  )[0].values[0];
  assert.equal(counts[0], counts[1]);
});
