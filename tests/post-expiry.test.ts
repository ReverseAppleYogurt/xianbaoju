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

test("召回扩展：点分隔日期 12.31截止 / 截止3.31（已过则明年）", () => {
  assert.deepEqual(parsePostExpiry({ title: "星巴克免费领毛毡相框 12.31截止" }, NOW), {
    expiresAt: "2026-12-31 23:59",
    confidence: "high",
  });
  assert.deepEqual(parsePostExpiry({ title: "境外消费首单5折 截止3.31" }, NOW), {
    expiresAt: "2027-03-31 23:59",
    confidence: "high",
  });
});

test("召回扩展：26号截止 / 截止到30号", () => {
  assert.deepEqual(parsePostExpiry({ title: "支付宝搜阿宝领寄件券 26号截止" }, NOW), {
    expiresAt: "2026-11-26 23:59",
    confidence: "high",
  });
  assert.deepEqual(parsePostExpiry({ title: "安踏返红包 截止到30号" }, NOW), {
    expiresAt: "2026-11-30 23:59",
    confidence: "high",
  });
});

test("召回扩展：周五19点截止（NOW 是周四）→ 次日 19:00", () => {
  assert.deepEqual(parsePostExpiry({ title: "黑眼圈社区 周五19点截止 20点瓜分" }, NOW), {
    expiresAt: "2026-11-27 19:00",
    confidence: "high",
  });
});

test("召回扩展：18点结束（裸时刻）→ 当天 18:00", () => {
  assert.deepEqual(parsePostExpiry({ title: "京东领购物金18点结束" }, NOW), {
    expiresAt: "2026-11-26 18:00",
    confidence: "high",
  });
});

test("召回扩展：月底截止 / 最后一天 → 当天或当月末 23:59", () => {
  assert.deepEqual(parsePostExpiry({ title: "工行八闽有礼 月底截止" }, NOW), {
    expiresAt: "2026-11-30 23:59",
    confidence: "high",
  });
  assert.deepEqual(parsePostExpiry({ title: "最后一天 淘宝闪购来伊份" }, NOW), {
    expiresAt: "2026-11-26 23:59",
    confidence: "high",
  });
});

test("时刻歧义修复：7点15分结束 是 07:15，不是「15 分钟后」", () => {
  assert.deepEqual(parsePostExpiry({ title: "淘宝1.1元限时优惠 7点15分结束" }, NOW), {
    expiresAt: "2026-11-26 07:15",
    confidence: "high",
  });
  // 反向回归：真正的相对时长仍按分钟算
  assert.deepEqual(parsePostExpiry({ title: "红包 15分钟截止" }, NOW), {
    expiresAt: "2026-11-26 10:15",
    confidence: "high",
  });
});

test("精准性：正文的旧活动日期不顺延，判为已过期（线上 21 条误判根因）", () => {
  const published = new Date(2026, 10, 20, 19, 41, 0); // 11-20 发布
  assert.deepEqual(
    parsePostExpiry(
      { title: "支付宝必得10+立减金", content: "活动于10月31日0点结束，赶紧上" },
      published
    ),
    { expiresAt: "2026-10-31 23:59", confidence: "high" }
  );
});

test("精准性：跨年日期仍顺延（11月发「1.16截止」→ 明年 1 月）", () => {
  assert.deepEqual(parsePostExpiry({ title: "京东领购物金活动，1.16截止" }, NOW), {
    expiresAt: "2027-01-16 23:59",
    confidence: "high",
  });
});

test("精准性：正文重量/价格不放日期（1.5kg / 19.9元包邮）", () => {
  assert.deepEqual(
    parsePostExpiry(
      {
        title: "李锦记鲜味生抽酱油调味1.5kg 4元",
        content: "1.5kg 到手4元，19.9元包邮区同款，先领楼上秒刹红包",
      },
      NOW
    ),
    { expiresAt: "", confidence: "none" }
  );
});

test("精准性：9.9元/19.9包邮 不被当日期（线上残留 2027 误判）", () => {
  assert.deepEqual(
    parsePostExpiry(
      { title: "贝亲金盏花面霜50g 9.9元试用领京红", content: "9.9元试用，数量有限领完结束" },
      NOW
    ),
    { expiresAt: "", confidence: "none" }
  );
});

test("精准性：括号注释里的「结束」不算截止（9.9（不用管结束））", () => {
  assert.deepEqual(
    parsePostExpiry(
      { title: "贝亲金盏花面霜50g 9.9元试用领京红", content: "是9.9（不用管结束）试用" },
      NOW
    ),
    { expiresAt: "", confidence: "none" }
  );
});

test("噪声不误判：券有效期/已结束叙述/无关文本 → none", () => {
  for (const title of [
    "麦当劳麦乐鸡块卷15元30万份7天有效期",
    "先加购 可领25元惊喜红包 有效期5分钟",
    "九方智投模拟赛结束了",
    "青春结束了 第一本看完结的小说",
    "组队活动已结束，反馈随机",
  ]) {
    assert.deepEqual(parsePostExpiry({ title }, NOW), { expiresAt: "", confidence: "none" }, title);
  }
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
