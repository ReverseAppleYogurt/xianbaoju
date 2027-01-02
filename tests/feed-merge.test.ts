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

test("源码契约：SSE 断线必须退避重连且就绪后停掉常驻轮询（2027-01-02 卡顿轮）", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/components/feed.tsx", import.meta.url), "utf8");

  // 1) onopen 就绪即停轮询 + 重置退避（删掉 stopPolling() 或 retryDelay 重置都会红）
  assert.match(
    src,
    /es\.onopen = \(\) => \{[\s\S]*?retryDelay = SSE_RETRY_BASE_MS;[\s\S]*?stopPolling\(\);[\s\S]*?\};/,
    "SSE onopen 必须重置退避并停止兜底轮询"
  );
  // 2) onerror 断线：先恢复轮询兜底，再按退避调度 startSse 重连（旧行为只降级不重连）
  assert.match(
    src,
    /es\.onerror = \(\) => \{[\s\S]*?startPolling\(\);[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?startSse\(\);[\s\S]*?\}, retryDelay\);[\s\S]*?retryDelay = Math\.min\(retryDelay \* 2, SSE_RETRY_MAX_MS\);/,
    "SSE onerror 必须轮询兜底 + setTimeout 退避重连 startSse"
  );
  // 3) 退避常量存在且封顶 60s
  assert.match(src, /const SSE_RETRY_BASE_MS = 5_000;/);
  assert.match(src, /const SSE_RETRY_MAX_MS = 60_000;/);
  // 4) 卸载/隐藏路径清理重连计划与轮询（防泄漏定时器）
  assert.match(src, /if \(retryTimer\) clearTimeout\(retryTimer\);/);
  assert.match(src, /stopPolling\(\);/);
  // 5) SSE 主通道本体仍在
  assert.match(src, /new EventSource\(/);
});
