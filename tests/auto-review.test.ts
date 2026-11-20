import test from "node:test";
import assert from "node:assert/strict";
import { judgePost, isPriceAnomaly, hasBadLink, type AiJudge } from "../src/lib/auto-review.ts";

const base = { platform: "", price: null as number | null, content: "" };

test("风险词 → delete，engine=rule，即使 AI 想 approve 也不翻案", async () => {
  let called = false;
  const ai: AiJudge = async () => {
    called = true;
    return "approve";
  };
  const v = await judgePost({ ...base, title: "赌博网站注册送彩金" }, { ai });
  assert.equal(v.action, "delete");
  assert.equal(v.engine, "rule");
  assert.equal(called, false, "硬闸门命中时 AI 不应被调用");
  assert.ok(v.reasons.length > 0);
  assert.match(v.reasons.join(" "), /风险词/);
});

test("抽奖噪音 → delete（即便含价格信号也不得 approve）", async () => {
  const v = await judgePost({ ...base, title: "转发抽奖送 iPhone 18 只要 1 元参与" });
  assert.equal(v.action, "delete");
  assert.equal(v.engine, "rule");
  assert.match(v.reasons.join(" "), /抽奖|助力|接龙/);
});

test("价格异常（原价与现价严重背离）→ delete", async () => {
  assert.equal(isPriceAnomaly(9.9, "原价 999 元现价 9.9"), true);
  assert.equal(isPriceAnomaly(3.5, "市场价 199，到手 3.5"), true);
  assert.equal(isPriceAnomaly(199, "原价 999 现价 199"), false, "正常折扣不判异常");
  assert.equal(isPriceAnomaly(null, "原价 999 现价 9.9"), false);
  const v = await judgePost({ ...base, title: "原价 999 元现价 9.9 元包邮", price: 9.9 });
  assert.equal(v.action, "delete");
  assert.match(v.reasons.join(" "), /价格异常/);
});

test("标题过短 → delete", async () => {
  const v = await judgePost({ ...base, title: "好价", minLength: undefined } as never);
  assert.equal(v.action, "delete");
  assert.match(v.reasons.join(" "), /标题过短|命中/);
});

test("明确好价 → approve，engine=rule，且绝不调用 AI", async () => {
  const ai: AiJudge = async () => {
    throw new Error("不应被调用");
  };
  const v = await judgePost(
    { ...base, title: "京东 优洁士衣物去油王券后 19.9 元", price: 19.9 },
    { ai }
  );
  assert.equal(v.action, "approve");
  assert.equal(v.engine, "rule");
  assert.equal(v.signal.deal, true);
});

test("信号模糊 + AI 返回 approve → approve，engine=rule+ai", async () => {
  const ai: AiJudge = async () => "approve";
  const v = await judgePost(
    { ...base, title: "森马官方旗舰店羽绒服合集男女同款冬季保暖外套", price: null },
    { ai }
  );
  assert.equal(v.action, "approve");
  assert.equal(v.engine, "rule+ai");
});

test("信号模糊 + AI 返回 delete → delete，engine=rule+ai", async () => {
  const ai: AiJudge = async () => "delete";
  const v = await judgePost({ ...base, title: "意大利小帆船德绒秋衣秋裤灰色 4XL" }, { ai });
  assert.equal(v.action, "delete");
  assert.equal(v.engine, "rule+ai");
});

test("信号模糊 + AI 抛错 → keep，engine=rule，理由含 AI 判定失败", async () => {
  const ai: AiJudge = async () => {
    throw new Error("gateway 500");
  };
  const v = await judgePost({ ...base, title: "Navigare 男士保暖内衣套装灰色 4XL 5XL" }, { ai });
  assert.equal(v.action, "keep");
  assert.equal(v.engine, "rule");
  assert.match(v.reasons.join(" "), /AI 判定失败/);
});

test("信号模糊 + 无 AI → keep，engine=rule（无 Key 不会撒谎）", async () => {
  const v = await judgePost({ ...base, title: "Navigare 男士保暖内衣套装灰色 4XL 5XL" });
  assert.equal(v.action, "keep");
  assert.equal(v.engine, "rule");
  assert.match(v.reasons.join(" "), /无 AI/);
});

test("私域诱导话术 + 可疑跳转 → badLink=true → delete", async () => {
  assert.equal(hasBadLink("领券加微信 abc 领取 https://x.tk/a1b2c3"), true);
  const v = await judgePost({
    ...base,
    title: "优洁士去油王 19.9 元好价",
    content: "领取方式：加微信 abc 领取 https://x.tk/a1b2c3",
    price: 19.9,
  });
  assert.equal(v.action, "delete");
  assert.match(v.reasons.join(" "), /诱导|可疑/);
});

test("content 里的正常白名单商品链接不判 badLink", () => {
  assert.equal(hasBadLink("详情 https://item.jd.com/123456.html 领券下单"), false);
});

test("所有 delete 结果 reasons 非空（可解释）", async () => {
  const cases = [
    { ...base, title: "赌博去油王 19.9 元好价优惠" },
    { ...base, title: "原价 999 现价 9.9 优惠券" },
    { ...base, title: "助力领券好价优惠" },
    { ...base, title: "短" },
  ];
  for (const c of cases) {
    const v = await judgePost(c);
    if (v.action === "delete") assert.ok(v.reasons.length > 0, `delete 必须有理由：${c.title}`);
  }
});
