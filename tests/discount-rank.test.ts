import test from "node:test";
import assert from "node:assert/strict";

import type { DiscountCandidate } from "../src/lib/discount.ts";
import { parseDiscount, rankByDiscount } from "../src/lib/discount.ts";

function makeRow(overrides: Partial<DiscountCandidate> = {}): DiscountCandidate {
  return {
    id: 1,
    title: "",
    content: "",
    coupon: "",
    price: null,
    published_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("解析：原价 ¥199 / 到手 ¥39", () => {
  const info = parseDiscount(makeRow({ title: "原价 ¥199 到手 ¥39", price: 999 }));
  assert.ok(info);
  assert.equal(info.originalPrice, 199);
  assert.equal(info.finalPrice, 39);
  assert.equal(info.source, "title/explicit");
  assert.ok(Math.abs(info.ratio - 160 / 199) < 1e-12);
  assert.equal(info.percent, 80.4);
});

test("解析：日常价1,299 券后 899（千分位 + 空格）", () => {
  const info = parseDiscount(makeRow({ title: "日常价1,299 券后 899" }));
  assert.ok(info);
  assert.equal(info.originalPrice, 1299);
  assert.equal(info.finalPrice, 899);
  assert.equal(info.percent, 30.8);
});

test("拒绝：原价 + db price 等于原价", () => {
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199", price: 199 })), null);
});

test("拒绝：只有现价，没有原价", () => {
  assert.equal(parseDiscount(makeRow({ title: "限时 ¥39", price: 39 })), null);
  assert.equal(parseDiscount(makeRow({ content: "到手 ¥39", price: 39 })), null);
});

test("拒绝：现价大于或等于原价（显式与 db 两条路径）", () => {
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199 到手 ¥199" })), null);
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199 券后 ¥299" })), null);
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199", price: 299 })), null);
});

test("拒绝：price_flag=suspect 且无显式到手价", () => {
  const info = parseDiscount(makeRow({ title: "原价 ¥199", price: 39, price_flag: "suspect" }));
  assert.equal(info, null);
});

test("拒绝：降幅超过九成", () => {
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥100 到手 ¥5" })), null);
});

test("边界：降幅恰好九成仍接受，percent=90", () => {
  const info = parseDiscount(makeRow({ title: "原价 ¥100 到手 ¥10" }));
  assert.ok(info);
  assert.equal(info.ratio, 0.9);
  assert.equal(info.percent, 90);
});

test("title 与 content 同时出现时，原价取 title 而非 content", () => {
  const info = parseDiscount(
    makeRow({ title: "原价 ¥199", content: "券后 ¥39；下面还有 原价 ¥999 到手 ¥9.9" })
  );
  assert.ok(info);
  assert.equal(info.originalPrice, 199);
  assert.equal(info.finalPrice, 39);
  assert.equal(info.source, "title/explicit");
});

test("title 与 content 同时出现时，显式到手价取 title 而非 content", () => {
  const info = parseDiscount(
    makeRow({ title: "原价 ¥199 到手 ¥99", content: "原价 ¥999 券后 ¥9.9" })
  );
  assert.ok(info);
  assert.equal(info.originalPrice, 199);
  assert.equal(info.finalPrice, 99);
  assert.equal(info.source, "title/explicit");
});

test("source 区分正文原价与 db 到手价", () => {
  const info = parseDiscount(makeRow({ title: "好价", content: "市场价 ¥500", price: 100 }));
  assert.ok(info);
  assert.equal(info.source, "content/db_price");
});

test("ratio 精度与 percent 四舍五入", () => {
  const info = parseDiscount(makeRow({ title: "原价 ¥333 到手 ¥111" }));
  assert.ok(info);
  assert.ok(Math.abs(info.ratio - 2 / 3) < 1e-12);
  assert.equal(info.percent, 66.7);
});

test("千分位、小数与全角 ￥", () => {
  const info = parseDiscount(makeRow({ title: "吊牌价￥1,234.50，到手￥1,134.50" }));
  assert.ok(info);
  assert.equal(info.originalPrice, 1234.5);
  assert.equal(info.finalPrice, 1134.5);
  assert.equal(info.percent, 8.1);
});

test("拒绝：差额不足 1 元", () => {
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥100 到手 ¥99.50" })), null);
});

test("拒绝：0、负数、NaN、Infinity 与空输入不抛异常", () => {
  assert.equal(parseDiscount(makeRow({ title: "原价 0 到手 0", price: 0 })), null);
  assert.equal(parseDiscount(makeRow({ title: "原价 -100 到手 -50", price: -50 })), null);
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199", price: Number.NaN })), null);
  assert.equal(
    parseDiscount(makeRow({ title: "原价 ¥199", price: Number.POSITIVE_INFINITY })),
    null
  );
  assert.equal(parseDiscount(makeRow({ title: "原价 ¥199 到手 ¥0" })), null);
  assert.equal(parseDiscount(null as unknown as DiscountCandidate), null);
});

test("排序：按 ratio 降序", () => {
  const rows = [
    makeRow({ id: 1, title: "原价 ¥200 到手 ¥100" }),
    makeRow({ id: 2, title: "原价 ¥100 到手 ¥20" }),
    makeRow({ id: 3, title: "原价 ¥1000 到手 ¥900" }),
  ];
  assert.deepEqual(
    rankByDiscount(rows).map((row) => row.id),
    [2, 1, 3]
  );
});

test("排序：同 ratio 按 published_at 倒序", () => {
  const rows = [
    makeRow({ id: 2, title: "原价 ¥200 到手 ¥100", published_at: "2026-01-01T00:00:00.000Z" }),
    makeRow({ id: 1, title: "原价 ¥100 到手 ¥50", published_at: "2026-02-01T00:00:00.000Z" }),
  ];
  assert.deepEqual(
    rankByDiscount(rows).map((row) => row.id),
    [1, 2]
  );
});

test("排序：同 ratio 同时间按 id 倒序", () => {
  const rows = [1, 3, 2].map((id) => makeRow({ id, title: "原价 ¥100 到手 ¥50" }));
  assert.deepEqual(
    rankByDiscount(rows).map((row) => row.id),
    [3, 2, 1]
  );
});

test("limit 截断、默认 20，非法 limit 不抛异常", () => {
  const rows = Array.from({ length: 25 }, (_, index) =>
    makeRow({ id: index + 1, title: `原价 ¥100 到手 ¥${99 - index}` })
  );
  assert.equal(rankByDiscount(rows).length, 20);
  assert.deepEqual(
    rankByDiscount(rows, 3).map((row) => row.id),
    [25, 24, 23]
  );
  assert.deepEqual(rankByDiscount(rows, 0), []);
  assert.deepEqual(rankByDiscount(rows, -1), []);
  assert.deepEqual(rankByDiscount(rows, Number.NaN), []);
});
