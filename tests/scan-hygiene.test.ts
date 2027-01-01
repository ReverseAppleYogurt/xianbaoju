/**
 * 2027-01-01 扫描修复卫生回归（c4-scan-hygiene）：
 * - H1 parseStamp 时/分/秒越界必须判非法（Date.UTC 会把 10:99:00 归一化成同一天的 11:39:00）；
 * - H2 stripTags 补齐 quot/apos/数字实体，且单轮解码（解出的 & 不再二次解码）；
 * - H3 isAllowedPushSubscriptionEndpoint 拒绝 userinfo 与非默认端口；
 * - H4 runOfficialRankIfDue 的节流判定与 last_run 写入共用 options.nowMs；
 * - H7 deploy/health-cron.sh 在 python3 缺失/解析失败时 fail-closed，不再 `|| true` 吞错。
 *
 * push.ts / official-rank-publish.ts 会拉起 db.ts（模块加载时读 DB_PATH）：行为用例放到
 * 子进程里跑，DB_PATH 只指向子进程自己的临时库，不污染本进程（本文件还会被
 * migrations-expiry.test.ts 同进程挂载），临时目录在 finally 清理。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseStamp, relativeTime, stamp } from "../src/lib/format.ts";
import { stripTags } from "../src/lib/html.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");
const fileUrl = (relative: string) => pathToFileURL(path.join(ROOT, relative)).href;

/** 在子进程里跑一段 ESM 脚本（可 import src/lib 里依赖 db.ts 的模块），返回最后一行 JSON */
function runInChild<T>(body: string): T {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-scan-hygiene-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DB_PATH: path.join(tmpDir, "test.db"),
  };
  delete env.SEED_DEMO;
  delete env.OFFICIAL_RANK_INTERVAL_MIN;
  const prelude = [
    'import { register } from "node:module";',
    `register(${JSON.stringify(fileUrl("tests/support/loader.mjs"))}, ${JSON.stringify(
      `${fileUrl("tests")}/`
    )});`,
  ].join("\n");
  try {
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", `${prelude}\n${body}`],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 }
    );
    assert.equal(
      res.status,
      0,
      `子进程断言失败：status=${res.status}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`
    );
    const lines = res.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1]) as T;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/* ------------------------------- H1 ------------------------------- */

test("H1 parseStamp：时/分/秒越界判非法（Date.UTC 归一化不再蒙混过关）", () => {
  for (const bad of [
    "2026-01-01 10:99:00",
    "2026-01-01 24:00:00",
    "2026-01-01 23:60:00",
    "2026-01-01 10:00:60",
    "2026-01-01 10:00:99",
    "2026-01-01 99:99:99",
  ]) {
    const d = parseStamp(bad);
    assert.ok(d instanceof Date, `${bad} 仍应返回 Date`);
    assert.ok(Number.isNaN(d.getTime()), `${bad} 应判为非法时间`);
    assert.equal(relativeTime(bad), "—", `${bad} 的展示必须回落「—」而不是被归一化后的时间`);
  }
  // 回归：合法边界与原有非法日期口径不变
  const good: Array<[string, string]> = [
    ["2026-01-01 00:00:00", "2026-01-01 00:00:00"],
    ["2026-01-01 23:59:59", "2026-01-01 23:59:59"],
    ["2026-01-01", "2026-01-01 00:00:00"],
    ["2026-01-01 10:30", "2026-01-01 10:30:00"],
  ];
  for (const [input, expected] of good) {
    const d = parseStamp(input);
    assert.equal(Number.isNaN(d.getTime()), false, `${input} 应合法`);
    assert.equal(stamp(d), expected);
  }
  assert.ok(Number.isNaN(parseStamp("2026-02-31 10:00:00").getTime()), "不存在的日期仍判非法");
  assert.ok(Number.isNaN(parseStamp("2026-13-01 10:00:00").getTime()), "越界月份仍判非法");
});

/* ------------------------------- H2 ------------------------------- */

test("H2 stripTags：补 quot/apos 与数字实体解码", () => {
  assert.equal(stripTags("<p>a&nbsp;b &amp; c &lt;d&gt;</p>"), "a b & c <d>");
  assert.equal(stripTags("&quot;hi&quot; &apos;x&apos; &#39;y&#39;"), `"hi" 'x' 'y'`);
  assert.equal(stripTags("<p>It&#8217;s OK</p>"), "It\u2019s OK");
  assert.equal(stripTags("&#x27;q&#x2F;"), "'q/");
  assert.equal(stripTags("&#128512;&#x1F600;"), "\u{1F600}\u{1F600}");
});

test("H2 stripTags：单轮解码，已解出的 & 不再二次解码", () => {
  assert.equal(stripTags("&amp;lt;"), "&lt;");
  assert.equal(stripTags("&amp;amp;"), "&amp;");
  assert.equal(stripTags("&amp;quot;"), "&quot;");
  assert.equal(stripTags("&amp;#39;"), "&#39;");
  // 源文本是「字面量 &lt;script&gt;」而不是真标签：解码一次后不应再出现尖括号
  const once = stripTags("&amp;lt;script&amp;gt;");
  assert.equal(once, "&lt;script&gt;");
  assert.equal(once.includes("<"), false, "单轮解码后不得还原成可执行标签");
});

test("H2 stripTags：非法数字实体不抛错、原样保留", () => {
  assert.equal(stripTags("&#x110000;"), "&#x110000;");
  assert.equal(stripTags("&#xD800;"), "&#xD800;");
  assert.equal(stripTags("&#0;"), "&#0;");
  assert.equal(stripTags("&#9999999999999999999999;"), "&#9999999999999999999999;");
  assert.equal(stripTags("&#xZZ;"), "&#xZZ;");
  assert.equal(stripTags("&#;"), "&#;");
});

/* ------------------------------- H3 ------------------------------- */

test("H3 isAllowedPushSubscriptionEndpoint：只放行 https 默认端口、无 userinfo 的厂商推送域", () => {
  const pushUrl = fileUrl("src/lib/push.ts");
  const result = runInChild<Record<string, boolean>>(`
const { isAllowedPushSubscriptionEndpoint: allowed } = await import(${JSON.stringify(pushUrl)});
console.log(JSON.stringify({
  fcm: allowed("https://fcm.googleapis.com/fcm/send/abc"),
  moz: allowed("https://updates.push.services.mozilla.com/wpush/v2/abc"),
  apple: allowed("https://web.push.apple.com/QH123"),
  explicit443: allowed("https://fcm.googleapis.com:443/x"),
  userinfo: allowed("https://u:p@fcm.googleapis.com/x"),
  userOnly: allowed("https://u@fcm.googleapis.com/x"),
  passOnly: allowed("https://:p@fcm.googleapis.com/x"),
  port8443: allowed("https://fcm.googleapis.com:8443/x"),
  http: allowed("http://fcm.googleapis.com/x"),
  otherHost: allowed("https://evil.example.com/x"),
  suffixAttack: allowed("https://fcm.googleapis.com.evil.com/x"),
}));
`);
  assert.equal(result.fcm, true, "合法 fcm endpoint 应放行");
  assert.equal(result.moz, true, "firefox endpoint 应放行");
  assert.equal(result.apple, true, "apple endpoint 应放行");
  assert.equal(result.explicit443, true, "显式默认端口 443 等价于无端口");
  assert.equal(result.userinfo, false, "带 u:p@ 的 endpoint 必须拒绝");
  assert.equal(result.userOnly, false, "带 u@ 的 endpoint 必须拒绝");
  assert.equal(result.passOnly, false, "带 :p@ 的 endpoint 必须拒绝");
  assert.equal(result.port8443, false, "非默认端口 8443 必须拒绝");
  assert.equal(result.http, false, "http 必须拒绝");
  assert.equal(result.otherHost, false, "非白名单域必须拒绝");
  assert.equal(result.suffixAttack, false, "后缀仿冒域必须拒绝");
});

/* ------------------------------- H4 ------------------------------- */

test("H4 runOfficialRankIfDue：节流判定与 last_run 写入都使用注入的 nowMs", () => {
  const dbUrl = fileUrl("src/lib/db.ts");
  const formatUrl = fileUrl("src/lib/format.ts");
  const publishUrl = fileUrl("src/lib/official-rank-publish.ts");
  const result = runInChild<{
    firstRan: boolean;
    firstStatus: string;
    row1: string | null;
    expected1: string;
    throttledNull: boolean;
    dueAgainRan: boolean;
    row2: string | null;
    expected2: string;
    stillThrottledNull: boolean;
  }>(`
const db = await import(${JSON.stringify(dbUrl)});
const publish = await import(${JSON.stringify(publishUrl)});
const { stamp } = await import(${JSON.stringify(formatUrl)});
const base = {
  configs: {
    jd: {
      appKey: "test-jd-key",
      appSecret: "test-jd-secret",
      pid: "site-1",
      siteId: "1001",
      positionId: "2002",
      apiUrl: "https://api.jd.test/router",
      sceneId: "1",
      timeoutMs: 500,
      maxRetries: 0,
      qps: 10,
      cacheTtlMs: 600000,
    },
    tb: null,
    pdd: null,
  },
  platforms: ["jd"],
  // 网关离线：采集记 error（非 disabled），仍会写 last_run，但完全不发真实请求
  fetchImpl: async () => {
    throw new Error("offline");
  },
};
const KEY = publish.OFFICIAL_RANK_LAST_RUN_KEY;
const readMarker = async () => {
  const row = await db.one("SELECT v FROM channels_meta WHERE k = ? LIMIT 1", [KEY]);
  return row ? row.v : null;
};
const nowMs = Date.UTC(2026, 6, 1, 0, 0, 0);
const first = await publish.runOfficialRankIfDue({ ...base, nowMs });
const row1 = await readMarker();
const throttled = await publish.runOfficialRankIfDue({ ...base, nowMs: nowMs + 30 * 60_000 });
const dueAgain = await publish.runOfficialRankIfDue({ ...base, nowMs: nowMs + 61 * 60_000 });
const row2 = await readMarker();
const stillThrottled = await publish.runOfficialRankIfDue({
  ...base,
  nowMs: nowMs + 61 * 60_000 + 29 * 60_000,
});
await db.closeStore();
console.log(JSON.stringify({
  firstRan: first !== null && first.throttled !== true,
  firstStatus: first && first.platforms[0] ? first.platforms[0].status : "",
  row1,
  expected1: stamp(new Date(nowMs)),
  throttledNull: throttled === null,
  dueAgainRan: dueAgain !== null && dueAgain.throttled !== true,
  row2,
  expected2: stamp(new Date(nowMs + 61 * 60_000)),
  stillThrottledNull: stillThrottled === null,
}));
`);
  assert.equal(result.firstRan, true, "首次调用应实际执行");
  assert.equal(result.firstStatus, "error", "fetch 桩抛错时采集应记 error（非 disabled）");
  assert.equal(result.row1, result.expected1, "last_run 必须按注入的 nowMs 记账");
  assert.equal(result.throttledNull, true, "nowMs+30min 距 last_run 不足 60min，应节流返回 null");
  assert.equal(result.dueAgainRan, true, "nowMs+61min 已过间隔，应放行");
  assert.equal(result.row2, result.expected2, "第二次写 last_run 同样按注入的 nowMs");
  assert.equal(
    result.stillThrottledNull,
    true,
    "按新 marker 再判：+29min 仍应节流（时钟口径一致）"
  );
});

test("H4 源码契约：runOfficialRankIfDue 内不再混用 Date.now() 做节流/记账", () => {
  const source = readSource("src/lib/official-rank-publish.ts");
  const start = source.indexOf("export async function runOfficialRankIfDue");
  assert.ok(start >= 0, "缺少 runOfficialRankIfDue");
  const fn = source.slice(start);
  assert.match(
    fn,
    /const nowMs = options\.nowMs \?\? Date\.now\(\);/,
    "函数顶部必须先取一次 nowMs"
  );
  assert.match(fn, /nowMs - lastMs < interval \* 60_000/, "节流比较必须用 nowMs");
  assert.match(fn, /stamp\(new Date\(nowMs\)\)/, "last_run 写入必须用同一个 nowMs");
  assert.equal(fn.includes("Date.now() - lastMs"), false, "不得再用真实时钟做节流比较");
  assert.equal(fn.includes("new Date(options.nowMs ?? Date.now())"), false, "不得再二次取时钟");
});

/* ------------------------------- H7 ------------------------------- */

test("H7 deploy/health-cron.sh：python3 缺失/解析失败走 fail-closed 告警分支", () => {
  const source = readSource("deploy/health-cron.sh");
  const start = source.indexOf('problem=""');
  const end = source.indexOf('if [ -n "$problem" ]');
  assert.ok(start >= 0 && end > start, "应能定位 problem 判定块");
  const block = source.slice(start, end);
  assert.equal(
    block.includes("|| true"),
    false,
    "python3 解析不得再用 || true 吞错（空输出会被当健康）"
  );
  assert.match(block, /command -v python3/, "必须先检查 python3 是否存在");
  assert.match(block, /\|\| parse_status=\$\?/, "必须捕获解析退出码");
  assert.match(block, /if \[ "\$parse_status" -ne 0 \]; then/, "解析退出码非 0 必须单独判定");
  assert.ok(
    (block.match(/problem="health 解析失败/g) ?? []).length >= 2,
    "python3 缺失与解析失败两条路径都要把 problem 置为非空（进入告警分支）"
  );
  // 正常分支输出保持原样：JSON 非法时打印「health 响应不是 JSON」且以 0 退出（此前语义不变）
  assert.match(block, /print\("health 响应不是 JSON"\)/);
  assert.ok(block.includes("health 解析失败（未找到 python3）"));
  assert.ok(block.includes("health 解析失败（python3 退出码 ${parse_status}）"));
});
