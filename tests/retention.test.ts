import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { RETENTION } from "../src/lib/data-retention.ts";

/**
 * 保留期一致性护栏（2026-11-24）。
 *
 * 背景：隐私政策、`scripts/prune.mjs`、`deploy/stats-cron.sh` 曾给出三个互相矛盾的口径
 * （30 天 / 「永久保留」/ 180 天）。合规陈述必须与实现一致，因此把数值收敛到
 * `src/lib/data-retention.ts`，并在这里对「脚本默认值」与「页面是否引用常量」做交叉断言。
 *
 * 这不是重复实现，而是防漂移：任一侧改了而另一侧没跟，测试直接红。
 */

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

test("保留期常量都是正整数且口径合理", () => {
  for (const [key, value] of Object.entries(RETENTION)) {
    assert.equal(typeof value, "number", `${key} 必须是数字`);
    assert.ok(Number.isInteger(value) && value > 0, `${key} 必须是正整数`);
    assert.ok(value >= 7, `${key} 小于 7 天不合理（会把正常数据删掉）`);
    assert.ok(value <= 3650, `${key} 超过 10 年，等价于永久保留`);
  }
  // 统计明细（180 天）必须比普通明细（30 天）长，否则趋势对比会缺数据
  assert.ok(RETENTION.statEventDays > RETENTION.detailDays, "统计明细保留期应长于普通明细");
});

test("scripts/prune.mjs 的默认保留天数与 RETENTION.detailDays 一致", () => {
  const src = read("scripts/prune.mjs");
  const match = /\?\?\s*(\d+)\s*\)\s*\|\|\s*(\d+)/.exec(src);
  assert.ok(match, "prune.mjs 的默认天数写法变了，需同步本测试与 RETENTION");
  const fallback = Number(match[2]);
  assert.equal(fallback, RETENTION.detailDays, "prune.mjs 默认值与 data-retention.ts 不一致");
});

test("scripts/prune.mjs 用户审计保留期与 RETENTION.userOpLogDays 一致", () => {
  const src = read("scripts/prune.mjs");
  const match = /const opDays = (\d+);/.exec(src);
  assert.ok(match, "prune.mjs 缺少 opDays，用户审计清理可能与隐私政策漂移");
  assert.equal(Number(match[1]), RETENTION.userOpLogDays);
  assert.match(src, /DELETE FROM user_ops_log WHERE created_at/);
});

test("scripts/prune-stat-events.mjs 默认值与 RETENTION.statEventDays 一致", () => {
  const src = read("scripts/prune-stat-events.mjs");
  const match = /:\s*(\d+)\s*\)\s*;/.exec(src);
  assert.ok(match, "prune-stat-events.mjs 的默认天数写法变了，需同步本测试与 RETENTION");
  assert.equal(Number(match[1]), RETENTION.statEventDays);
});

test("未确认订阅的清理窗口与 RETENTION.emailPendingDays 一致", () => {
  const src = read("src/lib/email-subscribers.ts");
  const match = /purgeUnconfirmed\(olderThanDays\s*=\s*(\d+)/.exec(src);
  assert.ok(match, "purgeUnconfirmed 的默认参数写法变了");
  assert.equal(Number(match[1]), RETENTION.emailPendingDays);
});

test("访问日志天数与 logrotate 配置一致（rotate 14）", () => {
  const src = read("deploy/logrotate-xianbaoju");
  assert.ok(!src.includes("\r"), "deploy/logrotate-xianbaoju 必须保持 LF 换行（BUG经验录 11.1）");
  const match = /rotate\s+(\d+)/.exec(src);
  assert.ok(match, "logrotate 配置里没有 rotate 指令");
  assert.equal(Number(match[1]), RETENTION.accessLogDays);
});

test("digest 的未确认订阅清理窗口与 emailPendingDays 一致", () => {
  const src = read("deploy/digest/send-digest.mjs");
  const match = /ago\(\s*(\d+)\s*\*\s*24\s*\*\s*60\s*\)/.exec(src);
  assert.ok(match, "send-digest.mjs 的清理窗口写法变了，需同步 RETENTION");
  assert.equal(Number(match[1]), RETENTION.emailPendingDays);
});

test("脚本与建表注释不得再声称 stat_events「永久留存」", () => {
  for (const rel of ["scripts/prune.mjs", "src/lib/schema.ts"]) {
    assert.ok(!read(rel).includes("永久留存"), `${rel} 仍声称永久留存，与 180 天口径矛盾`);
  }
  // stat_daily 才是长期数据，允许在注释里说「永久保留」，但必须指的是日聚合表
  assert.ok(read("scripts/prune.mjs").includes("stat_daily"), "应明确 stat_daily 才是长期数据");
});

test("prune-stat-events 的下限 clamp 不得高于默认保留期（否则默认值被静默顶掉）", () => {
  const src = read("scripts/prune-stat-events.mjs");
  const match = /Math\.max\(\s*(\d+)\s*,/.exec(src);
  assert.ok(match, "prune-stat-events.mjs 的 clamp 写法变了");
  const clamp = Number(match[1]);
  assert.ok(clamp > 0 && clamp <= RETENTION.statEventDays, `clamp=${clamp} 会覆盖默认保留期`);
});

test("隐私政策引用常量而不是硬编码数字，并覆盖统计与备份", () => {
  const src = read("src/app/(site)/about/privacy/page.tsx");
  assert.ok(src.includes("data-retention"), "隐私页应 import RETENTION");
  for (const key of [
    "accessLogDays",
    "statEventDays",
    "detailDays",
    "backupDays",
    "emailPendingDays",
    "userOpLogDays",
  ]) {
    assert.ok(src.includes(`RETENTION.${key}`), `隐私页缺少 ${key} 的披露`);
  }
  // 旧的错误口径不得残留（90 天推送日志、30 天访问日志硬编码）
  assert.ok(!/推送日志保留\s*90/.test(src), "不得再写「推送日志 90 天」");
  assert.ok(!/访问日志默认保留\s*30/.test(src), "不得再硬编码访问日志天数");
});

test("scripts/backup.mjs 轮转白名单不命中用户删除回滚备份", () => {
  const src = read("scripts/backup.mjs");
  const literal = /const BACKUP_NAME = \/((?:\\.|[^/\\])+)\/([a-z]*);/.exec(src);
  assert.ok(literal, "backup.mjs 缺少 BACKUP_NAME 白名单正则");
  assert.match(
    literal[1],
    /^\^zhxb-\\d\{4\}-\\d\{2\}-\\d\{2\}/,
    "轮转白名单前缀必须是 ^zhxb-YYYY-MM-DD"
  );
  assert.match(src, /BACKUP_NAME\.test\(f\)/, "轮转必须使用 BACKUP_NAME 白名单过滤");
  const re = new RegExp(literal[1], literal[2]);
  assert.ok(re.test("zhxb-2026-12-26_12-00-00.db"), "合法每日备份必须命中");
  assert.ok(!re.test("zhxb-user-delete-42-1760000000000.db"), "用户删除回滚备份不得被轮转命中");
  assert.ok(!re.test("zhxb-pre-fix-651.db"), "临时快照不得被轮转命中");
});

test("隐私页备份披露与 RETENTION.backupDays 及 scripts/backup.mjs 实际轮转份数一致", () => {
  const src = read("scripts/backup.mjs");
  const keep = /\.slice\((\d+)\)/.exec(src);
  assert.ok(keep, "backup.mjs 的保留份数写法变了，需同步本测试与 RETENTION");
  assert.equal(
    Number(keep[1]),
    RETENTION.backupDays,
    "backup.mjs 实际保留份数与 RETENTION.backupDays 不一致"
  );
  const privacy = read("src/app/(site)/about/privacy/page.tsx");
  assert.ok(privacy.includes("保留最近 {RETENTION.backupDays} 份"), "隐私页应按份数披露备份保留");
  assert.ok(!/保留\s*30\s*天/.test(privacy), "隐私页不得残留 30 天备份口径");
});

test("STAT_RETENTION_DAYS 为空或纯空白时 prune-stat-events 按 180 天而非 30 天计算 cutoff", async () => {
  const prevDays = process.env.STAT_RETENTION_DAYS;
  const prevTz = process.env.TZ_OFFSET;
  try {
    process.env.TZ_OFFSET = "8";
    for (const raw of ["", "   ", "\t\r\n"]) {
      process.env.STAT_RETENTION_DAYS = raw;
      // 每次带不同查询串重新求值模块，确保 env 在模块加载前生效
      const specifier = `../scripts/prune-stat-events.mjs?case=${encodeURIComponent(raw)}&v=${Date.now()}`;
      const mod = (await import(specifier)) as {
        resolveRetentionDays: (value?: string) => number;
        cutoffStamp: (days?: number) => string;
      };
      assert.equal(
        mod.resolveRetentionDays(),
        RETENTION.statEventDays,
        `STAT_RETENTION_DAYS=${JSON.stringify(raw)} 应按默认 180 天处理`
      );
      const now = Date.now();
      const cutoffMs = Date.parse(`${mod.cutoffStamp().replace(" ", "T")}Z`);
      const expected180 = now - RETENTION.statEventDays * 24 * 3600 * 1000 + 8 * 3600 * 1000;
      const wrong30 = now - 30 * 24 * 3600 * 1000 + 8 * 3600 * 1000;
      assert.ok(Math.abs(cutoffMs - expected180) < 5_000, "cutoffStamp() 必须按 180 天计算");
      assert.ok(
        Math.abs(cutoffMs - wrong30) > 100 * 24 * 3600 * 1000,
        "cutoffStamp() 不得被 empty=0 退化成 30 天"
      );
      // 非空数值解析与 30 天下限仍按原口径生效
      assert.equal(mod.resolveRetentionDays("45"), 45);
      assert.equal(mod.resolveRetentionDays("10"), 30);
      assert.equal(mod.resolveRetentionDays("bad"), RETENTION.statEventDays);
    }
  } finally {
    if (prevDays === undefined) delete process.env.STAT_RETENTION_DAYS;
    else process.env.STAT_RETENTION_DAYS = prevDays;
    if (prevTz === undefined) delete process.env.TZ_OFFSET;
    else process.env.TZ_OFFSET = prevTz;
  }
});

test("三个 cron 读取 .env.local 的 DB_PATH / TZ_OFFSET / WORKER_TOKEN 均去除 CRLF", () => {
  for (const rel of [
    "deploy/stats-cron.sh",
    "deploy/captcha-prune-cron.sh",
    "deploy/worker-fast-cron.sh",
  ]) {
    const src = read(rel);
    assert.ok(!src.includes("\r\n"), `${rel} 必须保持 LF 换行`);
    const envLines = src
      .split("\n")
      .filter((line) => /^[^#]*\bawk\b.*(DB_PATH|TZ_OFFSET|WORKER_TOKEN)=/.test(line));
    assert.ok(envLines.length > 0, `${rel} 未找到 env 读取行`);
    for (const line of envLines) {
      assert.ok(line.includes("| tr -d '\\r'"), `${rel} 的 env 读取未去 \\r: ${line}`);
    }
  }
});

test("删除 STAT_RETENTION_DAYS 后 resolveRetentionDays() 与 RETENTION.statEventDays 一致", async () => {
  const prevDays = process.env.STAT_RETENTION_DAYS;
  const prevTz = process.env.TZ_OFFSET;
  try {
    delete process.env.STAT_RETENTION_DAYS;
    process.env.TZ_OFFSET = "8";
    const specifier = `../scripts/prune-stat-events.mjs?no-days&v=${Date.now()}`;
    const mod = (await import(specifier)) as {
      resolveRetentionDays: (value?: string) => number;
    };
    assert.equal(
      mod.resolveRetentionDays(),
      RETENTION.statEventDays,
      "删除 STAT_RETENTION_DAYS 后必须回退默认 180 天，不得被第 31 行默认值改成 30 天"
    );
  } finally {
    if (prevDays === undefined) delete process.env.STAT_RETENTION_DAYS;
    else process.env.STAT_RETENTION_DAYS = prevDays;
    if (prevTz === undefined) delete process.env.TZ_OFFSET;
    else process.env.TZ_OFFSET = prevTz;
  }
});

test("仅配 SITE_TZ=America/New_York 时 cutoffStamp(180) 按 IANA 当前偏移（冬令时 -300 / 夏令时 -240）计算", async () => {
  const prevDays = process.env.STAT_RETENTION_DAYS;
  const prevTz = process.env.TZ_OFFSET;
  const prevSiteTz = process.env.SITE_TZ;
  try {
    delete process.env.STAT_RETENTION_DAYS;
    delete process.env.TZ_OFFSET;
    process.env.SITE_TZ = "America/New_York";
    const tzName =
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        timeZoneName: "longOffset",
      })
        .formatToParts(new Date())
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    const gm = /^GMT([+-])(\d{2}):?(\d{2})$/.exec(tzName);
    assert.ok(gm, `Intl 未能解析 America/New_York 偏移：${tzName}`);
    const expectedMin = (gm[1] === "-" ? -1 : 1) * (Number(gm[2]) * 60 + Number(gm[3]));
    assert.ok(expectedMin === -300 || expectedMin === -240, `预期偏移异常：${expectedMin}`);

    const specifier = `../scripts/prune-stat-events.mjs?site-tz-ny&v=${Date.now()}`;
    const mod = (await import(specifier)) as {
      cutoffStamp: (days?: number) => string;
      siteTzOffsetMinutes: (now?: Date) => number | null;
    };
    assert.equal(mod.siteTzOffsetMinutes(), expectedMin);
    const now = Date.now();
    const cutoffMs = Date.parse(`${mod.cutoffStamp(180).replace(" ", "T")}Z`);
    const expectedCutoff = now - 180 * 24 * 3600 * 1000 + expectedMin * 60_000;
    assert.ok(
      Math.abs(cutoffMs - expectedCutoff) < 5_000,
      "cutoffStamp(180) 必须按 SITE_TZ 当前偏移计算"
    );
    const wrongUtc8 = now - 180 * 24 * 3600 * 1000 + 8 * 3600 * 1000;
    assert.ok(Math.abs(cutoffMs - wrongUtc8) > 11 * 3600 * 1000, "不得回退成 UTC+8 默认偏移");
    // 仍在 180 天窗口内的事件（now - 179.5d）不得落在 cutoff 之前
    const withinCreatedAt = new Date(now - 179.5 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    assert.ok(withinCreatedAt >= mod.cutoffStamp(180), "180 天内的事件不得被误判为过期");
    // TZ_OFFSET 仍优先于 SITE_TZ；非法 SITE_TZ 回退 UTC+8
    process.env.TZ_OFFSET = "8";
    const overrideMod = (await import(
      `../scripts/prune-stat-events.mjs?tz-override&v=${Date.now()}`
    )) as { siteTzOffsetMinutes: (now?: Date) => number | null; tzOffsetMinutes: () => number };
    assert.equal(overrideMod.tzOffsetMinutes(), 480, "TZ_OFFSET 必须优先于 SITE_TZ");
    delete process.env.TZ_OFFSET;
    process.env.SITE_TZ = "Invalid/Zone";
    const invalidMod = (await import(
      `../scripts/prune-stat-events.mjs?tz-invalid&v=${Date.now()}`
    )) as { tzOffsetMinutes: () => number };
    assert.equal(invalidMod.tzOffsetMinutes(), 8 * 60, "非法 SITE_TZ 应回退 UTC+8");
  } finally {
    if (prevDays === undefined) delete process.env.STAT_RETENTION_DAYS;
    else process.env.STAT_RETENTION_DAYS = prevDays;
    if (prevTz === undefined) delete process.env.TZ_OFFSET;
    else process.env.TZ_OFFSET = prevTz;
    if (prevSiteTz === undefined) delete process.env.SITE_TZ;
    else process.env.SITE_TZ = prevSiteTz;
  }
});
