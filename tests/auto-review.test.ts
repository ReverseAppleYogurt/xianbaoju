import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { judgePost, isPriceAnomaly, hasBadLink, type AiJudge } from "../src/lib/auto-review.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";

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

/* ---------- 2026-11-22 shadow 抽查纠偏回归 ---------- */

test("单字「蹲」不再触发噪音闸门：蹲券/蹲好价的生活帖不被误删", async () => {
  for (const title of [
    "#月薪6千过出两万的生活质量#靠疯狂蹲券、抢霸王餐",
    "#淘宝##天猫#蹲到天猫免单攻略了 这波羊毛我先薅为敬",
  ]) {
    const v = await judgePost({ ...base, title, content: "蹲券攻略", price: null });
    assert.notEqual(v.action, "delete", `不应误删：${title}`);
  }
});

test("软优惠信号单独出现不足以自动放行：仅券/优惠/红包的软文转人工", async () => {
  for (const title of [
    "#好物分享# 这款草本舒缓膏真的绝了 天然植物配方",
    "早餐看看 每天可领大额红包 闪购搜8886",
  ]) {
    const v = await judgePost({ ...base, title, content: "领券下单更划算", price: null });
    assert.equal(v.action, "keep", `软信号应转人工：${title}`);
    assert.match(v.reasons.join(" "), /软优惠信号/);
  }
});

test("新闻/社会叙事语境不放行：正文含金额也不当线报", async () => {
  const v = await judgePost({
    ...base,
    title: "#女子利用极速退款薅羊毛被抓#大学生买多退少数百次被判刑",
    content: "涉案金额 1499 元，警方已介入调查",
    price: null,
  });
  assert.equal(v.action, "keep");
  assert.match(v.reasons.join(" "), /新闻/);
});

test("硬信号仍可自动放行：带数字价格的好价不受影响", async () => {
  const v = await judgePost({
    ...base,
    title: "怕冷星人牛奶绒四件套 直发只要 99 元 包邮",
    content: "到手 99 元",
    price: 99,
  });
  assert.equal(v.action, "approve");
  assert.equal(v.signal.deal, true);
});

test("硬信号+新闻语境仍转人工：金额出现在报道内容里不自动放行", async () => {
  const v = await judgePost({
    ...base,
    title: "通报：某平台促销纠纷 涉案 5000 元",
    content: "警方通报涉案 5000 元",
    price: null,
  });
  assert.equal(v.action, "keep");
});

test("【价格】标注是硬信号：采集线报常见格式自动放行", async () => {
  for (const title of [
    "【7.81】闪魔 苹果钢化膜2片+送贴膜神器",
    "【26起】觅橘 羊毛打底裤 徐璐推荐",
    "JD【12.5】京觅 四川爱媛果冻橙净重4.5斤",
  ]) {
    const v = await judgePost({ ...base, title, content: "", price: null });
    assert.equal(v.action, "approve", `【价格】应自动放行：${title}`);
    assert.equal(v.signal.deal, true);
  }
});

/* ---------- 2026-12-22 CON-02 并发互斥回归 ---------- */

test("并发互斥：同时触发两轮自审只调用一次 AI、只写一条审计日志（CON-02）", async () => {
  // auto-review-runner.ts 内部 import 无扩展名（./db 等），必须注册 loader 后再动态加载
  register("./support/loader.mjs", import.meta.url);

  const tmpDir = path.join(os.tmpdir(), `zhxb-autoreview-${process.pid}-${Date.now()}`);
  const dbFile = path.join(tmpDir, "test.db");
  const envKeys = [
    "DB_PATH",
    "SEED_DEMO",
    "AUTO_REVIEW_ENABLED",
    "AUTO_REVIEW_MODE",
    "AUTO_REVIEW_LIMIT",
    "AI_API_KEY",
    "AI_BASE_URL",
    "AI_MODEL",
    "PREPUBLISH_MANUAL_REVIEW",
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];

  let aiCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      aiCalls += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "approve" } }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  let db: typeof import("../src/lib/db.ts") | undefined;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object", "本地 AI stub 应拿到监听端口");
    const port = addr.port;

    process.env.DB_PATH = dbFile;
    delete process.env.SEED_DEMO;
    delete process.env.PREPUBLISH_MANUAL_REVIEW;
    delete process.env.AUTO_REVIEW_LIMIT;
    delete process.env.AI_MODEL;
    process.env.AUTO_REVIEW_ENABLED = "1";
    process.env.AUTO_REVIEW_MODE = "shadow";
    process.env.AI_API_KEY = "dummy";
    process.env.AI_BASE_URL = `http://127.0.0.1:${port}/v1`;

    db = await import("../src/lib/db.ts");
    const runner = await import("../src/lib/auto-review-runner.ts");
    const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
    assert.ok(channel && channel.id > 0, "新库应有默认频道");
    const at = stampMinutesAgo(0);
    // 模糊标题 + 无价格：规则层判 keep 并交给 AI 复判（走 /chat/completions）
    await db.insert(
      `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform,
         price, status, is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
       VALUES (?, ?, ?, '测试源', '', '', NULL, 'draft', 0, 0, 0, 0, ?, ?, ?)`,
      [
        channel.id,
        "森马官方旗舰店羽绒服合集男女同款冬季保暖外套",
        "信息不足待 AI 复判",
        at,
        `autoreview-race-${Date.now()}`,
        at,
      ]
    );
    const pending = await db.one<{ c: number }>(
      `SELECT COUNT(*) AS c FROM posts WHERE status = 'draft' AND reviewed_at = ''`
    );
    assert.equal(Number(pending?.c ?? 0), 1, "应恰好有 1 条待审 draft");

    const [first, second] = await Promise.all([
      runner.runAutoReviewOnce(true),
      runner.runAutoReviewOnce(true),
    ]);
    assert.equal(aiCalls, 1, "并发两轮自审只应调用一次 AI（无互斥时会变成 2 次）");
    assert.equal(
      await db
        .one<{ c: number }>("SELECT COUNT(*) AS c FROM auto_review_log")
        .then((row) => Number(row?.c ?? 0)),
      1,
      "并发两轮只应写一条审计日志"
    );
    assert.equal(
      [first, second].filter((r) => r.scanned > 0).length,
      1,
      "只有拿到锁的一轮会扫描，另一轮直接返回空结果"
    );
    assert.equal(first.mode, "shadow");
    assert.equal(second.mode, "shadow");
    assert.equal(first.engine, "rule+ai");
  } finally {
    if (db) await db.closeStore();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
