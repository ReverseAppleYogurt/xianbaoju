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

/**
 * uv-truth-20261229 / uv-c-proxy：无头浏览器 UA 统计降噪接线守护。
 * 与上面同款源码断言（proxy.ts 依赖 next/server，node:test 不能直接 import），
 * 仅追加新用例，既有断言与 mock 计数一律不动。
 */

const collectPageviewBody = (() => {
  const start = src.indexOf("function collectPageview");
  assert.ok(start > 0, "找不到 collectPageview");
  const nextFn = src.indexOf("\nfunction ", start + 20);
  return nextFn > 0 ? src.slice(start, nextFn) : src.slice(start);
})();

function headlessBranchSource(): string {
  const start = collectPageviewBody.indexOf("if (isHeadlessBrowserUserAgent(ua))");
  assert.ok(start > 0, "proxy 必须接线 isHeadlessBrowserUserAgent(ua)");
  const commentStart = collectPageviewBody.lastIndexOf("// 无头浏览器 UA", start);
  const end = collectPageviewBody.indexOf("const postMatch =", start);
  assert.ok(end > start, "无头分支必须位于既有 pageview 路径之前");
  return collectPageviewBody.slice(commentStart > 0 ? commentStart : start, end);
}

async function loadStatCollect(): Promise<typeof import("../src/lib/stat-collect.ts")> {
  return import("../src/lib/stat-collect.ts");
}

const HEADLESS_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36";
const REAL_LINUX_CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36";
const REAL_WINDOWS_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36";
const GOOGLEBOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

test("无头 UA 旁路写 crawler/Bot-Headless、visitorKey 为空、不进 PV/UV，且统计降噪非安全边界", () => {
  const importBlock = src.slice(
    src.indexOf('from "./lib/stat-collect"') - 900,
    src.indexOf('from "./lib/stat-collect"')
  );
  assert.match(importBlock, /isHeadlessBrowserUserAgent,/, "必须从 stat-collect 导入判定函数");

  const crawlerIdx = collectPageviewBody.indexOf("if (isCrawlerUserAgent(ua))");
  const headlessIdx = collectPageviewBody.indexOf("if (isHeadlessBrowserUserAgent(ua))");
  const excludeIdx = collectPageviewBody.indexOf(
    "isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)"
  );
  assert.ok(crawlerIdx > 0 && excludeIdx > headlessIdx && headlessIdx > crawlerIdx);
  assert.equal(
    collectPageviewBody.match(/isHeadlessBrowserUserAgent\(ua\)/g)?.length,
    1,
    "无头判定只能出现一次"
  );

  const block = headlessBranchSource();
  assert.match(block, /if \(isHeadlessBrowserUserAgent\(ua\)\) \{/);
  assert.match(block, /kind:\s*"crawler"/);
  assert.match(block, /sourceType:\s*"crawler"/);
  assert.match(block, /source:\s*"Bot-Headless"/);
  assert.match(block, /visitorKey:\s*""/, "旁路事件不写访客键");
  assert.match(block, /device:\s*"desktop"/);
  assert.match(block, /deviceModel:\s*""/);
  assert.match(block, /deviceOs:\s*""/);
  assert.match(block, /deviceBrowser:\s*""/);
  assert.match(block, /region:\s*classifyRegion\(ip0\)/);
  assert.match(block, /ipLabel:\s*maskIpLabel\(ip0\)/);
  assert.match(block, /path:\s*pathname/);
  assert.match(block, /targetType:\s*"site"/);
  assert.match(block, /targetId:\s*0/);
  assert.match(block, /channelSlug:\s*""/);
  assert.match(block, /rateLimit\(`crawl:\$\{ip0\}`, 120, 60_000\)\.ok\) \{/);
  assert.match(
    block,
    /rateLimit\(`crawl:\$\{ip0\}`, 120, 60_000\)\.ok\) \{[\s\S]*?\n      \}\n      return;\n    \}/,
    "无论节流是否通过都 return，不继续写 pageview"
  );
  assert.match(block, /\n          ip0\n        \)\.catch\(\(\) => \{\}\);/, "第二参数传完整 ip0");
  const code = block
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  assert.doesNotMatch(code, /403|NextResponse|status:/, "统计降噪不得返回 403 或改访问放行");
  assert.match(block, /统计降噪（非安全边界）/);
  assert.match(block, /不返回 403、不改访问放行、不封 IP/);
  assert.equal(block.match(/kind:\s*"crawler"/g)?.length, 1);
});

test("无头 UA 精确指纹命中；真实 Linux/Windows Chrome/116（含 KHTML, like Gecko）走既有 pageview 路径", async () => {
  const collect = await loadStatCollect();
  assert.equal(
    typeof collect.isHeadlessBrowserUserAgent,
    "function",
    "依赖另一 Coder 在 stat-collect.ts 落地 isHeadlessBrowserUserAgent"
  );
  assert.equal(collect.isHeadlessBrowserUserAgent(HEADLESS_UA), true);
  assert.equal(collect.isHeadlessBrowserUserAgent(REAL_LINUX_CHROME_UA), false);
  assert.equal(collect.isHeadlessBrowserUserAgent(REAL_WINDOWS_CHROME_UA), false);
  assert.equal(collect.isHeadlessBrowserUserAgent(""), false);
  // 真实 Chrome 未被无头分支截走：分支顺序上无头在 pageview 之前，且判定返回 false
  assert.ok(
    collectPageviewBody.indexOf("if (isHeadlessBrowserUserAgent(ua))") <
      collectPageviewBody.indexOf("isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)")
  );
  assert.equal(collectPageviewBody.match(/kind:\s*"pageview"/g)?.length, 1);
});

test("与 isCrawlerUserAgent 的优先级：已知爬虫 UA 仍按 crawlerBrand 记品牌", async () => {
  const collect = await loadStatCollect();
  assert.equal(collect.isCrawlerUserAgent(GOOGLEBOT_UA), true);
  assert.equal(collect.crawlerBrand(GOOGLEBOT_UA), "Google");
  assert.equal(
    collectPageviewBody.indexOf("if (isCrawlerUserAgent(ua))") <
      collectPageviewBody.indexOf("if (isHeadlessBrowserUserAgent(ua))"),
    true,
    "已知爬虫分支必须先于无头分支"
  );
  assert.equal(
    collectPageviewBody.match(/source:\s*crawlerBrand\(ua\)/g)?.length,
    1,
    "既有 crawlerBrand 品牌口径不变"
  );
});
