import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  COMMENT_LINK_PLACEHOLDER,
  countCommentLinkSlots,
  extractCommentUrls,
  prepareSiteComment,
  trimCommentUrl,
} from "../src/lib/comment-links.ts";
import { renderCommentContent } from "../src/lib/comment-render.ts";
import { MIGRATIONS } from "../src/lib/migrations.ts";

test("评论链接工具：URL 提取保序、去尾部标点，不与中文正文粘连", () => {
  assert.equal(trimCommentUrl("https://u.jd.com/abc，"), "https://u.jd.com/abc");
  assert.equal(trimCommentUrl("https://item.jd.com/1.html)."), "https://item.jd.com/1.html");
  assert.deepEqual(
    extractCommentUrls("领券https://u.jd.com/a1下单，再看 https://p.pinduoduo.com/b2。"),
    ["https://u.jd.com/a1", "https://p.pinduoduo.com/b2"]
  );
  assert.equal(countCommentLinkSlots("a[链接]b[链接]"), 2);
  assert.equal(countCommentLinkSlots("无链接"), 0);
});

test("站内评论预处理：纯链接文本为空（拒绝），带文字保留占位与 URL 顺序", () => {
  const only = prepareSiteComment("https://example.com/only-link-1");
  assert.equal(only.text, "");
  assert.equal(only.urls.length, 1);

  const mixed = prepareSiteComment("好价https://u.jd.com/abc，快冲 https://p.pinduoduo.com/xyz");
  assert.equal(mixed.text, "好价 ，快冲");
  assert.equal(mixed.content, "好价[链接]，快冲 [链接]");
  assert.deepEqual(mixed.urls, ["https://u.jd.com/abc", "https://p.pinduoduo.com/xyz"]);
  assert.equal(countCommentLinkSlots(mixed.content), mixed.urls.length);
});

test("站内评论预处理：超过 200 字被截断后只保留仍在正文里的占位槽", () => {
  const raw = `${"字".repeat(195)} https://u.jd.com/abc`;
  const prepared = prepareSiteComment(raw);
  assert.equal(prepared.content.length, 200);
  assert.equal(countCommentLinkSlots(prepared.content), prepared.urls.length);
  if (countCommentLinkSlots(prepared.content) === 0) assert.deepEqual(prepared.urls, []);
});

test("评论渲染：已转链占位还原为带 sponsored 的目标链接", () => {
  const html = renderCommentContent("领券[链接]下单", [
    {
      slot: 0,
      raw_url: "https://u.jd.com/abc",
      target_url: "https://union-click.jd.com/ours",
      provider: "jd",
      label: "去京东购买",
    },
  ]);
  assert.ok(html.includes('href="https://union-click.jd.com/ours"'));
  assert.ok(html.includes('rel="nofollow sponsored noopener noreferrer"'));
  assert.ok(html.includes(">去京东购买</a>"));
  assert.ok(html.startsWith("领券<a "));
  assert.ok(html.endsWith("</a>下单"));
});

test("评论渲染：未转链但白名单内回落原链，非白名单/缺槽位保持纯文本占位", () => {
  const unconverted = renderCommentContent("[链接]", [
    {
      slot: 0,
      raw_url: "https://item.jd.com/123.html",
      target_url: "",
      provider: "",
      label: "",
    },
  ]);
  assert.ok(unconverted.includes('href="https://item.jd.com/123.html"'));
  assert.ok(unconverted.includes('rel="nofollow noopener noreferrer"'));
  assert.ok(!unconverted.includes("sponsored"));

  const blocked = renderCommentContent("[链接][链接]", [
    {
      slot: 0,
      raw_url: "https://evil.example.com/x",
      target_url: "",
      provider: "",
      label: "",
    },
    {
      slot: 1,
      raw_url: "https://evil.example.com/y",
      target_url: "javascript:alert(1)",
      provider: "jd",
      label: "去京东购买",
    },
  ]);
  assert.equal(blocked, "[链接][链接]");
  assert.ok(!blocked.includes("<a "));
});

test("评论渲染：全量转义正文，占位按出现顺序匹配 slot（与链接数组顺序无关）", () => {
  const html = renderCommentContent('<script>alert("x")</script>[链接] [链接]', [
    {
      slot: 0,
      raw_url: "https://u.jd.com/a",
      target_url: "https://p.pinduoduo.com/p1",
      provider: "pdd",
      label: "去拼多多购买",
    },
  ]);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(html.includes("去拼多多购买"));
  // 第二个占位没有对应 slot → 保持纯文本
  assert.ok(html.endsWith(" [链接]"));
  assert.equal(html.split("<a ").length - 1, 1);
});

test("迁移 v45：创建 comment_links 表与唯一 index，且可重复执行", () => {
  const migration = MIGRATIONS.find((m) => m.version === 45);
  assert.ok(migration, "缺少 v45 迁移");
  assert.equal(migration.name, "comment_links");
  const db = new Database(":memory:");
  for (const sql of migration.sql) db.exec(sql);
  // 幂等重跑
  for (const sql of migration.sql) db.exec(sql);
  const cols = (db.prepare("PRAGMA table_info(comment_links)").all() as { name: string }[]).map(
    (c) => c.name
  );
  assert.deepEqual(cols, [
    "id",
    "comment_id",
    "post_id",
    "slot",
    "raw_url",
    "target_url",
    "provider",
    "label",
  ]);
  const idx = (db.prepare("PRAGMA index_list(comment_links)").all() as { name: string }[]).map(
    (i) => i.name
  );
  assert.ok(idx.includes("uq_comment_links_slot"));
  assert.ok(idx.includes("idx_comment_links_post"));
  db.prepare(
    `INSERT INTO comment_links (comment_id, post_id, slot, raw_url) VALUES (1, 2, 0, ?)`
  ).run("https://u.jd.com/a");
  assert.throws(() =>
    db
      .prepare(`INSERT INTO comment_links (comment_id, post_id, slot, raw_url) VALUES (1, 2, 0, ?)`)
      .run("https://u.jd.com/b")
  );
  db.close();
});

test("占位符常量与渲染输入一致", () => {
  assert.equal(COMMENT_LINK_PLACEHOLDER, "[链接]");
});
