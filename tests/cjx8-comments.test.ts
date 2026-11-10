import test from "node:test";
import assert from "node:assert/strict";

import {
  combineCommentTime,
  looksWaf,
  normCommentText,
  parseComments,
} from "../src/lib/cjx8-comments.ts";

const FIXTURE = `
<div class="comment-list">
  <div class="comment-item">
    <div class="comment-avatar">冲</div>
    <div>
      <div class="comment-info">冲冲冲 <span class="comment-time">11-09 20:20</span></div>
      <div class="comment-content"><p>蹲蹲链接</p></div>
    </div>
  </div>
  <div class="comment-item">
    <div class="comment-avatar">玖</div>
    <div>
      <div class="comment-info">玖 <i class="tag tag-blue">作者</i> <span class="comment-time">11-09 20:22</span></div>
      <div class="comment-content"><blockquote>冲冲冲：蹲蹲链接</blockquote><p>补在主楼啦</p></div>
    </div>
  </div>
  <div class="comment-item">
    <div class="comment-avatar">C</div>
    <div>
      <div class="comment-info">C同学 <span class="comment-time">11-09 20:25</span></div>
      <div class="comment-content"><p>已下单，谢谢</p></div>
    </div>
  </div>
</div>
`;

test("cjx8 评论：解析作者、时间、正文与引用", () => {
  const list = parseComments(FIXTURE, {
    postPublishedAt: "2026-11-09 20:15:05",
    now: Date.UTC(2026, 10, 9, 13, 0),
  });
  assert.equal(list.length, 3);

  assert.equal(list[0].author, "冲冲冲");
  assert.equal(list[0].content, "蹲蹲链接");
  assert.equal(list[0].quote, "");
  assert.equal(list[0].createdAt, "2026-11-09 20:20:00");
  assert.equal(list[0].isAuthor, false);

  assert.equal(list[1].author, "玖");
  assert.equal(list[1].isAuthor, true);
  assert.equal(list[1].quote, "冲冲冲：蹲蹲链接");
  assert.equal(list[1].content, "补在主楼啦");
  assert.equal(list[1].createdAt, "2026-11-09 20:22:00");

  // 指纹稳定：同一页重复解析结果一致
  const again = parseComments(FIXTURE, {
    postPublishedAt: "2026-11-09 20:15:05",
    now: Date.UTC(2026, 10, 9, 13, 0),
  });
  assert.deepEqual(
    again.map((c) => c.sourceId),
    list.map((c) => c.sourceId)
  );
});

test("cjx8 评论：作者名不把「作者」标签与时间算进去", () => {
  const list = parseComments(FIXTURE, {
    postPublishedAt: "2026-11-09 20:15:05",
    now: Date.UTC(2026, 10, 9, 13, 0),
  });
  for (const c of list) {
    assert.ok(!c.author.includes("作者"));
    assert.ok(!c.author.includes("20:2"));
  }
});

test("cjx8 评论：时间跨年与非法值", () => {
  // 固定 now，避免 2027 年后墙钟变化让跨年回退断言变红
  const now = Date.UTC(2026, 10, 9, 13, 0);
  assert.equal(
    combineCommentTime("11-09 20:20", "2026-11-09 20:15:05", now),
    "2026-11-09 20:20:00"
  );
  assert.equal(
    combineCommentTime("01-02 08:00", "2025-12-30 10:00:00", now),
    "2026-01-02 08:00:00"
  );
  assert.equal(
    combineCommentTime("12-31 23:59", "2026-01-02 00:00:00", now),
    "2025-12-31 23:59:00"
  );
  assert.equal(combineCommentTime("13-40 99:99"), undefined);
  assert.equal(combineCommentTime(""), undefined);
});

test("cjx8 评论：WAF 页识别，空评论区不误判", () => {
  assert.equal(looksWaf("<html><title>安全校验</title>请稍候</html>"), true);
  assert.equal(looksWaf("<html>Just a moment...</html>"), true);
  assert.equal(looksWaf("", 403), true);
  assert.equal(
    looksWaf("<html><title>正常帖子</title><div class='article-content'>正文</div></html>"),
    false
  );
});

test("cjx8 评论：正文去噪与长度上限", () => {
  assert.equal(normCommentText("<p>你好&nbsp; 世界</p>"), "你好 世界");
  assert.equal(normCommentText("").length, 0);
  const long = normCommentText("字".repeat(900));
  assert.equal(long.length, 500);
  assert.equal(parseComments("<div></div>").length, 0);
});
