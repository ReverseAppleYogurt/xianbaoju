import test from "node:test";
import assert from "node:assert/strict";

import {
  declaredCommentCount,
  normCommentStamp,
  parseIxbkComments,
} from "../src/lib/ixbk-comments.ts";

/** 结构取自 2026-11-15 实测详情页（news.ixbk.net/weibo/7456557.html），只做删减 */
const FIXTURE = `
<div id="comment" class="post-comment">
  <div class="comment-list">
    <div class="title">评论列表<span class="xb-cmtn">3 条</span></div>
    <div class="ul">
      <div class="li transition">
        <span class="louzhutoux xb-cmtav lzav">白</span>
        <div class="clbody">
          <div class="cinfo clearfix">
            <span class="author"><a href="/record/weibo/%E7%99%BD%E8%8F%9C.html">白菜</a><span class="level-mark level-louzu">楼主</span></span>
            <span class="c-time">2026-11-11 15:33:14</span>
            <span class="c-ip">广东</span><span class="cmt-fl">1L</span>
          </div>
          <div class="c-neirong">[猪头]互助专用楼层，乱发的一律删+禁言！
            <div class="c-dianping">
              <span class="dianpingming"><a>yangdan_fei</a></span>
              <span class="dianpingshijian">2026-11-11 15:35:58</span>
              <div class="dianpingneirong">263954391<div class="tishi">智能AI助手提醒您：已帮您把京东ID转成链接 <a target="_blank" href="https://u.jd.com/o18SaR9">https://u.jd.com/o18SaR9</a></div></div>
            </div>
          </div>
        </div>
      </div>
      <div class="li transition">
        <span class="louzhutoux xb-cmtav">令</span>
        <div class="clbody">
          <div class="cinfo clearfix">
            <span class="author"><a href="/record/weibo/ling.html">令方其</a></span>
            <span class="c-time">2026-11-11 16:54:30</span>
          </div>
          <div class="c-neirong">怎么有这么难看的衣服</div>
        </div>
      </div>
      <div class="li transition">
        <span class="louzhutoux xb-cmtav">h</span>
        <div class="clbody">
          <div class="cinfo clearfix">
            <span class="author"><a href="/record/weibo/h.html">heeheedidihengheng</a></span>
            <span class="c-time">2026-11-11 18:31:39</span>
          </div>
          <div class="c-neirong">下了两单[柯基]</div>
        </div>
      </div>
    </div>
  </div>
</div>
`;

test("ixbk 评论：一级评论取作者/时间/正文，楼中楼拍平并带 quote", () => {
  const list = parseIxbkComments(FIXTURE);
  assert.equal(list.length, 4);

  assert.equal(list[0].author, "白菜");
  assert.equal(list[0].createdAt, "2026-11-11 15:33:14");
  assert.equal(list[0].content, "[猪头]互助专用楼层，乱发的一律删+禁言！");
  assert.equal(list[0].quote, "");
  assert.equal(list[0].isAuthor, true);

  assert.equal(list[1].author, "yangdan_fei");
  assert.equal(list[1].createdAt, "2026-11-11 15:35:58");
  assert.equal(list[1].content, "263954391");
  assert.equal(list[1].quote, "白菜：[猪头]互助专用楼层，乱发的一律删+禁言！");
  assert.equal(list[1].isAuthor, false);

  assert.equal(list[2].author, "令方其");
  assert.equal(list[2].content, "怎么有这么难看的衣服");
  assert.equal(list[3].author, "heeheedidihengheng");
});

test("ixbk 评论：站方 AI 助手提示整块剔除，不留外链与提示语", () => {
  const list = parseIxbkComments(FIXTURE);
  for (const c of list) {
    assert.ok(!c.content.includes("智能AI助手"));
    assert.ok(!c.content.includes("u.jd.com"));
    assert.ok(!c.quote.includes("智能AI助手"));
  }
});

test("ixbk 评论：父评论正文不把楼中楼拼进来", () => {
  const first = parseIxbkComments(FIXTURE)[0];
  assert.ok(!first.content.includes("yangdan_fei"));
  assert.ok(!first.content.includes("263954391"));
  assert.ok(!first.content.includes("2026-11-11 15:35:58"));
});

test("ixbk 评论：指纹稳定且互不冲突", () => {
  const a = parseIxbkComments(FIXTURE);
  const b = parseIxbkComments(FIXTURE);
  assert.deepEqual(
    a.map((c) => c.sourceId),
    b.map((c) => c.sourceId)
  );
  assert.equal(new Set(a.map((c) => c.sourceId)).size, a.length);
  for (const c of a) assert.match(c.sourceId, /^[0-9a-f]{16}$/);
});

test("ixbk 评论：时间必须是完整日期，缺失/非法一律丢弃", () => {
  assert.equal(normCommentStamp("2026-11-11 15:33:14"), "2026-11-11 15:33:14");
  assert.equal(normCommentStamp("2026-11-11 15:33"), "2026-11-11 15:33:00");
  assert.equal(normCommentStamp("11-11 15:33"), "");
  assert.equal(normCommentStamp("2026-13-11 15:33:14"), "");
  assert.equal(normCommentStamp("2026-02-31 10:00:00"), "");
  assert.equal(normCommentStamp(""), "");

  const bad = `
  <div id="comment"><div class="comment-list"><div class="ul">
    <div class="li"><div class="clbody">
      <div class="cinfo"><span class="author"><a>无时间</a></span><span class="c-time">11-11 15:33</span></div>
      <div class="c-neirong">缺年份的评论</div>
    </div></div>
  </div></div></div>`;
  assert.equal(parseIxbkComments(bad).length, 0);
});

test("ixbk 评论：没有评论区返回空，声明条数可读", () => {
  assert.equal(parseIxbkComments("<html><body><p>正文</p></body></html>").length, 0);
  assert.equal(parseIxbkComments("").length, 0);
  assert.equal(declaredCommentCount(FIXTURE), 3);
  assert.equal(declaredCommentCount("<html></html>"), -1);
});

test("ixbk 评论：正文脱敏与长度上限", () => {
  const html = `
  <div id="comment"><div class="comment-list"><div class="ul">
    <div class="li"><div class="clbody">
      <div class="cinfo"><span class="author"><a>甲</a></span><span class="c-time">2026-11-11 10:00:00</span></div>
      <div class="c-neirong">加我 13812345678 看链接 https://example.com/a</div>
    </div></div>
  </div></div></div>`;
  const [c] = parseIxbkComments(html);
  assert.ok(!c.content.includes("13812345678"));
  assert.ok(!c.content.includes("https://example.com/a"));
  assert.ok(c.content.length <= 500);
});

test("ixbk 评论：站方助手提示直接挂在正文里时也要剔除", () => {
  // 实测形态：京东 ID 后面紧跟 `.tishi`（不是楼中楼里的那种）
  const html = `
  <div id="comment"><div class="comment-list"><div class="ul">
    <div class="li"><div class="clbody">
      <div class="cinfo"><span class="author"><a>野火月亮</a></span><span class="c-time">2026-11-14 21:00:00</span></div>
      <div class="c-neirong">276483859<div class="tishi">智能AI助手提醒您：已帮您把京东ID转成链接 <a target="_blank" href="https://u.jd.com/abc">https://u.jd.com/abc</a></div></div>
    </div></div>
  </div></div></div>`;
  const [c] = parseIxbkComments(html);
  assert.equal(c.content, "276483859");
  assert.ok(!c.content.includes("智能AI助手"));
  assert.ok(!c.content.includes("u.jd.com"));
  assert.deepEqual(c.links, []);
});

test("ixbk 评论：正文里的用户链接按占位顺序提取，站方 .tishi 链接不进入 links", () => {
  const html = `
  <div id="comment"><div class="comment-list"><div class="ul">
    <div class="li"><div class="clbody">
      <div class="cinfo"><span class="author"><a>白菜</a></span><span class="c-time">2026-11-14 21:00:00</span></div>
      <div class="c-neirong">领券 https://u.jd.com/abc 下单 <a href="https://p.pinduoduo.com/xyz">https://p.pinduoduo.com/xyz</a><div class="tishi">已转链接 <a href="https://u.jd.com/tishi">https://u.jd.com/tishi</a></div></div>
    </div></div>
  </div></div></div>`;
  const [c] = parseIxbkComments(html);
  assert.equal(c.content, "领券 [链接] 下单 [链接]");
  assert.deepEqual(c.links, ["https://u.jd.com/abc", "https://p.pinduoduo.com/xyz"]);
  assert.ok(!c.links.includes("https://u.jd.com/tishi"));
});

test("ixbk 评论：楼中楼回复的链接独立归属，不与父评论混在一起", () => {
  const html = `
  <div id="comment"><div class="comment-list"><div class="ul">
    <div class="li"><div class="clbody">
      <div class="cinfo"><span class="author"><a>楼主</a></span><span class="c-time">2026-11-14 21:00:00</span></div>
      <div class="c-neirong">主评论 https://u.jd.com/parent
        <div class="c-dianping">
          <span class="dianpingming"><a>路人</a></span>
          <span class="dianpingshijian">2026-11-14 21:05:00</span>
          <div class="dianpingneirong">回复里补一个 https://item.jd.com/200.html</div>
        </div>
      </div>
    </div></div>
  </div></div></div>`;
  const list = parseIxbkComments(html);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0].links, ["https://u.jd.com/parent"]);
  assert.deepEqual(list[1].links, ["https://item.jd.com/200.html"]);
});
