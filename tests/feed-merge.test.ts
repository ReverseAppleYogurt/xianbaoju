import test from "node:test";
import assert from "node:assert/strict";

import { mergeFeedItems } from "../src/lib/feed-merge.ts";
import type { FeedPost } from "../src/lib/types.ts";

function post(id: number, publishedAt: string, isPinned = 0, monetizable = 0): FeedPost {
  return {
    id,
    channel_id: 1,
    title: `t${id}`,
    content: "",
    image: "",
    source_name: "",
    source_url: "",
    author: "",
    platform: "",
    price: null,
    coupon: "",
    status: "published",
    is_pinned: isPinned,
    is_ad: 0,
    hot: 0,
    pv: 0,
    published_at: publishedAt,
    created_at: publishedAt,
    channel_name: "",
    channel_prefix: "",
    channel_color: "",
    channel_slug: "",
    comment_count: 0,
    clicks: 0,
    monetizable,
  };
}

test("合并增量：重复 id 不重复插入", () => {
  const prev = [post(2, "2026-01-01 10:00:00")];
  const next = mergeFeedItems(prev, [post(2, "2026-01-01 10:00:00")], 50);
  assert.deepEqual(
    next.map((p) => p.id),
    [2]
  );
});

test("合并增量：新帖按时间倒序插到最前，同分钟按 id 倒序", () => {
  const prev = [post(1, "2026-01-01 09:59:00"), post(2, "2026-01-01 09:58:00")];
  const next = mergeFeedItems(
    prev,
    [post(4, "2026-01-01 10:00:00"), post(3, "2026-01-01 10:00:00")],
    50
  );
  assert.deepEqual(
    next.map((p) => p.id),
    [4, 3, 1, 2]
  );
});

test("合并增量：置顶帖全部保留且排在普通帖之前", () => {
  const prev = [post(9, "2026-01-01 08:00:00", 1), post(1, "2026-01-01 09:00:00")];
  const next = mergeFeedItems(prev, [post(2, "2026-01-01 10:00:00")], 2);
  assert.deepEqual(
    next.map((p) => p.id),
    [9, 2, 1]
  );
});

test("合并增量：普通帖按 pageSize 截断，且不丢服务端已有条目", () => {
  const prev = [post(1, "2026-01-01 09:00:00"), post(2, "2026-01-01 08:00:00")];
  const next = mergeFeedItems(prev, [post(3, "2026-01-01 10:00:00")], 2);
  assert.deepEqual(
    next.map((p) => p.id),
    [3, 1]
  );
});

test("合并增量：pageSize 非法时至少保留 1 条", () => {
  const next = mergeFeedItems([], [post(1, "2026-01-01 10:00:00")], 0);
  assert.deepEqual(
    next.map((p) => p.id),
    [1]
  );
});

test("合并增量：有我方转链的帖子排在无转链帖之前，组内仍按时间倒序", () => {
  const prev = [post(1, "2026-01-01 09:59:00"), post(2, "2026-01-01 09:58:00")];
  const incoming = [post(3, "2026-01-01 09:00:00", 0, 1), post(4, "2026-01-01 10:00:00", 0, 0)];
  const next = mergeFeedItems(prev, incoming, 50);
  assert.deepEqual(
    next.map((p) => p.id),
    [3, 4, 1, 2],
    "可转链帖即使更旧也要排在无转链的新帖之前"
  );
});

test("合并增量：置顶帖仍排最前，即使它没有我方转链", () => {
  const prev = [post(9, "2026-01-01 08:00:00", 1), post(1, "2026-01-01 09:00:00")];
  const next = mergeFeedItems(prev, [post(2, "2026-01-01 10:00:00", 0, 1)], 50);
  assert.deepEqual(
    next.map((p) => p.id),
    [9, 2, 1]
  );
});
