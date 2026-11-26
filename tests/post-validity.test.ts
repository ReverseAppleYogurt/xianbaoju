import test from "node:test";
import assert from "node:assert/strict";
import { INVALID_HIDE_SCORE, scoreValidity, type ValidityInput } from "../src/lib/post-validity.ts";

/** 失效评分：与列表阈值同源，权重改动必须同步这里。 */
const NOW = "2026-11-26 10:00:00";
const STALE = "2026-08-28 10:00:00";

const base: ValidityInput = {
  expiresAt: "",
  expiryConfidence: 0,
  publishedAt: "2026-11-25 10:00:00",
  hasImage: true,
  commentDeadCount: 0,
};

const score = (patch: Partial<ValidityInput>) => scoreValidity({ ...base, ...patch }, NOW, STALE);

test("干净帖：无任何信号 → 0 / 空依据", () => {
  assert.deepEqual(score({}), { score: 0, reason: "" });
});

test("高置信已过期 → 50（刚好达到隐藏阈值）", () => {
  const r = score({ expiresAt: "2026-11-26 09:00", expiryConfidence: 2 });
  assert.equal(r.score, 50);
  assert.equal(r.reason, "expired");
  assert.equal(r.score >= INVALID_HIDE_SCORE, true);
});

test("低置信过期不写时间（confidence=1）不计分", () => {
  assert.equal(score({ expiresAt: "2026-11-01 00:00", expiryConfidence: 1 }).score, 0);
});

test("评论失效证据：1/2/3 条 → 20/35/50", () => {
  assert.equal(score({ commentDeadCount: 1 }).score, 20);
  assert.equal(score({ commentDeadCount: 2 }).score, 35);
  assert.equal(score({ commentDeadCount: 3 }).score, 50);
  assert.equal(score({ commentDeadCount: 9 }).score, 50);
});

test("源站标记失效 → 60（直接越过阈值，最强信号）", () => {
  const r = score({ sourceDead: true });
  assert.equal(r.score, 60);
  assert.ok(r.reason.includes("source_dead"));
});

test("重算保留采集侧写入的 source_dead（previousReason）", () => {
  const r = score({ previousReason: "expired,source_dead" });
  assert.equal(r.score, 60);
  assert.ok(r.reason.includes("source_dead"));
});

test("帖龄 >90 天 +20；无图 +5；可叠加", () => {
  assert.equal(score({ publishedAt: "2026-08-01 10:00:00" }).score, 20);
  assert.equal(score({ hasImage: false }).score, 5);
  assert.equal(score({ publishedAt: "2026-08-01 10:00:00", hasImage: false }).score, 25);
});

test("组合：过期 + 2 条评论失效 → 85", () => {
  const r = score({
    expiresAt: "2026-11-26 09:00",
    expiryConfidence: 2,
    commentDeadCount: 2,
  });
  assert.equal(r.score, 85);
  assert.equal(r.reason, "expired,comment_dead:2");
});

test("上限 100：source_dead + 过期 + 3 条评论 + stale + 无图", () => {
  const r = score({
    sourceDead: true,
    expiresAt: "2026-11-26 09:00",
    expiryConfidence: 2,
    commentDeadCount: 5,
    publishedAt: "2026-08-01 10:00:00",
    hasImage: false,
  });
  assert.equal(r.score, 100);
});
