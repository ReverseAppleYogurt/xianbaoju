import test from "node:test";
import assert from "node:assert/strict";
import {
  ABSURD_PRICE,
  HIGH_PRICE,
  flagForPrice,
  judgePrice,
  skuAmounts,
} from "../src/lib/post-price.ts";

/**
 * 价格可信度：本项目的真实反例优先。
 * 812xxx 那条来自线上真实数据（RAB 羽绒服，货号 QDB-811293.33 被当成价格）。
 */

test("货号误判：标题里的型号数字与价格相等时标记 suspect", () => {
  const title = "RAB 睿坡 Electron Pro 男女800篷欧洲鹅绒连帽保暖轻量羽绒服 QDB-811293.33元包邮";
  assert.deepEqual(skuAmounts(title), [811293.33]);
  assert.equal(flagForPrice(811293.33, title), "suspect");
});

test("万元级真商品标记 high，而不是 suspect", () => {
  // 标题取自线上真实数据（沃尔沃/劳力士均 >10 万，不能按「离谱金额」误判）
  assert.equal(flagForPrice(391900, "沃尔沃V60 智远 25款 指导价391900元 全款裸车2…"), "high");
  assert.equal(flagForPrice(HIGH_PRICE, "整箱茅台"), "high");
  assert.equal(flagForPrice(121859, "劳力士 绿水鬼 潜航者型系列 毫米自动上链腕表 121859…"), "high");
});

test("超上限金额即使没有货号上下文也标记 suspect", () => {
  assert.equal(flagForPrice(ABSURD_PRICE + 1, "某商品"), "suspect");
});

test("正常好价保持空标记（不许误杀）", () => {
  for (const [price, title] of [
    [12.55, "小黄象鸡翅根350g*5+罗氏虾*2 凑单后12.55"],
    [9.9, "金龙鱼乌冬面100g*5袋9.9元"],
    [954.9, "飞鹤 臻爱倍护 900g 6罐 954.9元"],
    [9999, "手机 9999元"],
  ] as const) {
    assert.equal(flagForPrice(price, title), "", `${title} 不应被打标`);
  }
});

test("规格数字不会被误认成货号（500ml*20瓶、拍2件、200*230cm）", () => {
  assert.deepEqual(skuAmounts("伊利 250ml*21盒*2箱 67.81元"), []);
  assert.deepEqual(skuAmounts("康尔馨纯棉四件套1.5m床单款被套200*230cm 424元"), []);
  assert.deepEqual(skuAmounts("超亚小王子蒸汽眼罩拍3件30片 25元"), []);
});

test("边界：空值/负数/非数不抛异常且不产生标记", () => {
  for (const price of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    assert.equal(flagForPrice(price as number | null | undefined, "标题"), "");
  }
  assert.deepEqual(judgePrice(null, "标题"), { price: null, flag: "", reason: "无有效价格" });
});

test("judgePrice 保留原值（只打标记，不改写价格）", () => {
  assert.deepEqual(judgePrice(811293.33, "QDB-811293.33元"), {
    price: 811293.33,
    flag: "suspect",
    reason: "疑似货号/型号或离谱金额",
  });
  assert.deepEqual(judgePrice(12.55, "好价"), { price: 12.55, flag: "", reason: "正常" });
});
