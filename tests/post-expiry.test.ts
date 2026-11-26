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

test("今晚0点/12点跨天到次日00:00，24点当天23:59（监督修复）", () => {
  assert.deepEqual(parsePostExpiry({ title: "今晚0点截止" }, NOW), {
    expiresAt: "2026-11-27 00:00",
    confidence: "high",
  });
  assert.deepEqual(parsePostExpiry({ title: "今晚12点结束" }, NOW), {
    expiresAt: "2026-11-27 00:00",
    confidence: "high",
  });
});

test("已过期的 D日截止 推进到未来，不返回过期时间（监督修复）", () => {
  // NOW=11-26，"25日截止"已过 → 必须是下月 25 日，不能是 11-25。
  const r = parsePostExpiry({ title: "1元抢，25日截止" }, NOW);
  assert.equal(r.confidence, "high");
  assert.equal(r.expiresAt, "2026-12-25 23:59");
  assert.ok(new Date(r.expiresAt.replace(" ", "T")).getTime() > NOW.getTime());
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
