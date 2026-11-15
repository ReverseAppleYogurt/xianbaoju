import { test } from "node:test";
import assert from "node:assert/strict";
import { isCjx8PostUrl } from "../src/lib/cjx8-comments.ts";

/** 只认帖子页：避免把用户可控的 source_url 变成任意请求入口（SSRF 面） */
test("cjx8 评论同步：只认 /post/<digits> 的帖子页", () => {
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/2187903"), true);
  assert.equal(isCjx8PostUrl("https://www.cjx8.com/post/2187903"), true);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/2187903?from=list"), true);
  assert.equal(isCjx8PostUrl("  https://cjx8.com/post/2187903  "), true);
});

test("cjx8 评论同步：非帖子页与仿冒域名一律拒绝", () => {
  assert.equal(isCjx8PostUrl(""), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/abc"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com.evil.com/post/1"), false);
  assert.equal(isCjx8PostUrl("https://evil.com/post/1"), false);
  assert.equal(isCjx8PostUrl("javascript:alert(1)"), false);
});
