import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * proxy 采集分支的接线守护（2026-11-24）。
 *
 * 为什么用源码断言而不是行为测试：proxy 依赖 NextRequest 与运行期注入，纯单测成本高；
 * 但「AI 爬虫纳入 crawler 统计」这件事一旦被整段删掉，全部单测仍会绿，
 * 后台爬虫画像却会永远为 0（正是本项目反复出现的「假实现」模式）。
 * 因此这里锁住三个关键接线点，任一消失即红。
 */

const src = fs.readFileSync(path.join(process.cwd(), "src", "proxy.ts"), "utf8");

test("proxy 仍识别爬虫 UA 并写入 crawler 事件（不是只加常量没人用）", () => {
  assert.match(src, /isCrawlerUserAgent\(ua\)/, "proxy 必须调用 isCrawlerUserAgent 判定爬虫");
  assert.match(src, /kind:\s*"crawler"/, "必须写入 kind=crawler 事件");
  assert.match(
    src,
    /source:\s*crawlerBrand\(ua\)/,
    "品牌短名必须来自 crawlerBrand(ua)（UA 原文不落库）"
  );
});

test("豁免判定顺序：管理员与自家探针先于爬虫采集", () => {
  // 必须在 collectPageview 函数体内比较：文件顶部的 import 顺序会污染 indexOf
  const start = src.indexOf("function collectPageview");
  assert.ok(start > 0, "找不到 collectPageview");
  const nextFn = src.indexOf("\nfunction ", start + 20);
  const body = nextFn > 0 ? src.slice(start, nextFn) : src.slice(start);

  const admin = body.indexOf("verifyAdminSessionToken");
  const probe = body.indexOf("isProbeUserAgent");
  const crawler = body.indexOf("isCrawlerUserAgent");
  assert.ok(admin >= 0 && probe >= 0 && crawler >= 0, "三处判定之一缺失");
  assert.ok(admin < crawler, "管理员豁免必须在爬虫判定之前");
  assert.ok(probe < crawler, "自家探针豁免必须在爬虫判定之前");
});

test("爬虫事件不写访客键（避免 PII 与 UV 污染）", () => {
  const block = src.slice(
    src.indexOf('kind: "crawler"') - 400,
    src.indexOf('kind: "crawler"') + 900
  );
  assert.match(block, /visitorKey:\s*""/, "crawler 事件的 visitorKey 必须为空串");
});

test("60s 行为窗口旁路：在 admin/IP 排除之后、pageview recordStat 之前早退，写 crawler/Bot-Profile", () => {
  const start = src.indexOf("function collectPageview");
  assert.ok(start > 0, "找不到 collectPageview");
  const nextFn = src.indexOf("\nfunction ", start + 20);
  const body = nextFn > 0 ? src.slice(start, nextFn) : src.slice(start);

  const excludeIdx = body.indexOf("isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)");
  const behaviorIdx = body.indexOf("checkPvBehaviorBurst(visitorKey, pathname)");
  const pageviewIdx = body.indexOf('kind: "pageview"');
  const recordIdx = body.indexOf("void recordStat(", excludeIdx);
  assert.ok(excludeIdx >= 0 && behaviorIdx >= 0 && pageviewIdx >= 0 && recordIdx >= 0);
  assert.ok(excludeIdx < behaviorIdx, "行为判定必须发生在来源 IP 排除之后");
  assert.ok(behaviorIdx < recordIdx && behaviorIdx < pageviewIdx, "行为判定必须早于 pageview 写入");

  const block = body.slice(body.indexOf("if (checkPvBehaviorBurst", excludeIdx), pageviewIdx);
  assert.match(block, /if \(checkPvBehaviorBurst\(visitorKey, pathname\)\.bypass\) \{/);
  assert.match(block, /kind:\s*"crawler"/, "旁路事件不得新增 kind");
  assert.match(block, /sourceType:\s*"crawler"/);
  assert.match(block, /source:\s*"Bot-Profile"/);
  assert.match(block, /visitorKey:\s*""/, "旁路事件不得写访客键");
  assert.match(block, /rateLimit\(`pv-bot:\$\{ip\}`, 120, 60_000\)/);
  assert.match(block, /return;/, "命中必须早退，不能继续写 pageview");
  // IP 排除之后的 pageview 路径里 device 与 visitorKey 只计算一次并复用
  const pvPath = body.slice(excludeIdx);
  assert.equal(pvPath.match(/makePageviewVisitorKey\(/g)?.length, 1);
  assert.equal(pvPath.match(/classifyDevice\(ua\)/g)?.length, 1);
});
