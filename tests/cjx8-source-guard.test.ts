/**
 * cjx8 数据保护回归测试：机读出口（RSS / /api/feed / SSE / /api/rank / facts.json / llms*.txt）
 * 不批量再出口 cjx8 官方接口源帖；页面列表与页面热榜不受影响。
 *
 * 刻意不 import src/lib/db.ts（node --test 的 TS 文件在同一进程内顺序执行，
 * 共享 globalThis 与模块注册表——触碰全局 store 会扰动其他测试文件的库隔离，
 * 2026-12-31 实测会把 delete-post-fingerprint 的 rm+reopen 打穿）。
 * SQL 谓词在独立 :memory: 库上真值验证；接线用源码契约断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openDatabase } from "../src/lib/sqlite-driver.ts";
import { CJX8_SOURCE_EXCLUDE_SQL, isCjx8SourceUrl } from "../src/lib/dedupe-cjx8.ts";

test("CJX8_SOURCE_EXCLUDE_SQL 与 isCjx8SourceUrl 同口径：http/https/www/大小写都排除", () => {
  const db = openDatabase(":memory:");
  try {
    db.run("CREATE TABLE _cjx8_guard_probe (id INTEGER PRIMARY KEY, source_url TEXT)");
    // 10 个变体：5 个必须排除（cjx8 各形态 + query 内嵌）、5 个必须保留（空/仿冒/其他）
    const rows: Array<[string | null]> = [
      [null],
      [""],
      ["https://example.com/x"],
      ["https://cjx8.com/post/123"],
      ["http://cjx8.com/post/123"],
      ["https://www.cjx8.com/post/45?x=1"],
      ["HTTPS://CJX8.COM/POST/9"],
      ["https://cjx8.com.evil.com/post/1"],
      ["https://evil.com/?u=http://cjx8.com/post/1"],
      ["https://cjx8.com/openapi/post"],
    ];
    for (const [u] of rows) {
      db.run("INSERT INTO _cjx8_guard_probe (source_url) VALUES (?)", [u] as never);
    }
    const kept = db.exec(
      `SELECT COUNT(*) AS c FROM _cjx8_guard_probe p WHERE ${CJX8_SOURCE_EXCLUDE_SQL}`
    );
    // 5 行保留：null、空串、example、后缀仿冒（cjx8.com.evil.com）、openapi 路径
    assert.equal(Number(kept[0]?.values?.[0]?.[0] ?? 0), 5, "谓词应保留 5 行（空/其他/后缀仿冒）");
    // 与 JS 判据方向一致：谓词保留的行 JS 判据必须判非 cjx8（JS 严格锚定，只会更松不会更紧）
    const keptRows = db.exec(
      `SELECT source_url FROM _cjx8_guard_probe p WHERE ${CJX8_SOURCE_EXCLUDE_SQL}`
    );
    for (const row of keptRows[0]?.values ?? []) {
      assert.equal(
        isCjx8SourceUrl(row[0]),
        false,
        `谓词保留的行 JS 判据也必须判非 cjx8：${row[0]}`
      );
    }
    // 5 行剔除：cjx8 http/https/www/大写 + query 内嵌 cjx8 链接（LIKE % 跨段 → 过删 fail-closed）
    const dropped = db.exec(
      `SELECT source_url FROM _cjx8_guard_probe p WHERE NOT ${CJX8_SOURCE_EXCLUDE_SQL}`
    );
    assert.equal(
      dropped[0]?.values?.length ?? 0,
      5,
      "谓词应剔除 5 行（4 个 cjx8 形态 + 1 个 query 内嵌）"
    );
    for (const row of dropped[0]?.values ?? []) {
      assert.ok(
        isCjx8SourceUrl(row[0]) || /:\/\/(?:www\.)?cjx8\.com\/post\//i.test(String(row[0])),
        `谓词排除的行必须含 cjx8.com/post/ 形态：${row[0]}`
      );
    }
  } finally {
    db.close();
  }
});

test("queries：listNewer 恒剔除 cjx8；listPosts/rankPosts 按开关剔除且开关进缓存键", () => {
  const src = fs.readFileSync(new URL("../src/lib/queries.ts", import.meta.url), "utf8");
  // listNewer（/api/feed 唯一出口）恒剔除
  assert.match(
    src,
    /listNewer[\s\S]{0,600}CJX8_SOURCE_EXCLUDE_SQL/,
    "listNewer 必须引用 CJX8_SOURCE_EXCLUDE_SQL"
  );
  // listPosts 开关位 + 缓存键位
  assert.match(src, /opts\.excludeCjx8 \? "nc" : ""/, "listPosts 缓存键必须含 excludeCjx8 位");
  assert.match(
    src,
    /if \(opts\.excludeCjx8\) where\.push\(CJX8_SOURCE_EXCLUDE_SQL\)/,
    "listPostsUncached 必须按开关追加谓词"
  );
  // rankPosts 开关位 + 缓存键位（页面热榜共用函数，不能全局剔除）
  assert.match(src, /opts\?\.excludeCjx8 \? "nc" : ""/, "rankPosts 缓存键必须含 excludeCjx8 位");
  assert.match(
    src,
    /rankPostsUncached\(window, since, opts\?\.excludeCjx8 \?\? false\)/,
    "rankPosts 必须把开关传给 uncached"
  );
});

test("路由接线：机读出口全部开启 excludeCjx8，页面调用全部不带", () => {
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  // 开：RSS 全站/频道、facts.json、/api/rank
  assert.match(
    read("../src/app/rss.xml/route.ts"),
    /excludeCjx8: true/,
    "全站 RSS 必须剔除 cjx8 源"
  );
  assert.match(
    read("../src/app/(site)/c/[slug]/rss.xml/route.ts"),
    /excludeCjx8: true/,
    "频道 RSS 必须剔除 cjx8 源"
  );
  assert.match(
    read("../src/app/facts.json/route.ts"),
    /excludeCjx8: true/,
    "facts.json 必须剔除 cjx8 源"
  );
  assert.match(
    read("../src/app/api/rank/route.ts"),
    /rankPosts\(window, \{ excludeCjx8: true \}\)/,
    "/api/rank 必须剔除 cjx8 源"
  );
  // 开：llms*.txt 也是批量机读出口
  for (const llms of ["../src/app/llms.txt/route.ts", "../src/app/llms-full.txt/route.ts"]) {
    assert.match(read(llms), /excludeCjx8: true/, `llms 出口必须剔除 cjx8 源：${llms}`);
  }
  // 关：页面（首页/频道/热榜页/详情页）不得开启
  for (const page of [
    "../src/app/(site)/page.tsx",
    "../src/app/(site)/c/[slug]/page.tsx",
    "../src/app/(site)/rank/[window]/page.tsx",
    "../src/app/(site)/p/[id]/page.tsx",
  ]) {
    assert.doesNotMatch(
      read(page),
      /excludeCjx8/,
      `页面不得剔除 cjx8 源（展示不受保护影响）：${page}`
    );
  }
  // SSE 事件流：入库 publish 前有 cjx8 闸门
  assert.match(
    read("../src/lib/ingest.ts"),
    /if \(!isCjx8SourceUrl\(item\.url\) && !isCjx8SourceUrl\(sourceUrl\)\) \{\s*publish\(/,
    "ingest SSE publish 前必须有 cjx8 闸门"
  );
});
