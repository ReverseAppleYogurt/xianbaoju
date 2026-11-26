import test from "node:test";
import assert from "node:assert/strict";
import { parsePostExpiry } from "../src/lib/post-expiry.ts";

/** 过期解析：真实反例优先，低置信不写，站点墙钟口径。 */
const NOW = new Date(2026, 10, 26, 10, 0, 0); // 2026-11-26 10:00 本地墙钟

test("相对时长：15分钟截止 → 10:15 高置信", () => {
  assert.deepEqual(parsePostExpiry({ title: "1.1元红包，15分钟截止" }, NOW), {
    expiresAt: "2026-11-26 10:15",
    confidence: "high",
  });
});

test("相对时长：1小时后结束 → 11:00 高置信", () => {
  assert.deepEqual(parsePostExpiry({ title: "券1小时后结束" }, NOW), {
    expiresAt: "2026-11-26 11:00",
    confidence: "high",
  });
});

test("明确日期：24日截止（早于今天则按明年）→ 23:59 高置信", () => {
  assert.deepEqual(parsePostExpiry({ title: "0.1元抢新品 24日截止" }, NOW), {
    expiresAt: "2026-12-24 23:59",
    confidence: "high",
  });
});

test("今晚8点截团 → 20:00 高置信；今晚24点 → 23:59", () => {
  assert.deepEqual(parsePostExpiry({ title: "今晚8点截团买一送一" }, NOW), {
    expiresAt: "2026-11-26 20:00",
    confidence: "high",
  });
  assert.deepEqual(parsePostExpiry({ title: "今晚24点结束" }, NOW), {
    expiresAt: "2026-11-26 23:59",
    confidence: "high",
  });
});

test("模糊表达不臆造：限时/秒杀/今天/双11 → none", () => {
  for (const title of ["限时1024份", "秒杀929件", "今天天气好", "双11巅峰价6.8折", ""]) {
    assert.deepEqual(parsePostExpiry({ title }, NOW), { expiresAt: "", confidence: "none" }, title);
  }
});

test("低置信表达：今晚结束但无时刻 → low，expiresAt 空", () => {
  assert.deepEqual(parsePostExpiry({ title: "今晚结束，最后机会" }, NOW), {
    expiresAt: "",
    confidence: "low",
  });
});

test("异常输入不抛：超长串 / null / 非法 now → none", () => {
  assert.deepEqual(parsePostExpiry({ title: "x".repeat(5000) + "15分钟截止" }, NOW), {
    expiresAt: "",
    confidence: "none",
  });
  assert.deepEqual(parsePostExpiry({ title: null, content: undefined }, NOW), {
    expiresAt: "",
    confidence: "none",
  });
  assert.deepEqual(parsePostExpiry({ title: "15分钟截止" }, new Date(NaN)), {
    expiresAt: "",
    confidence: "none",
  });
});
