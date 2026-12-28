import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

import {
  CONTENT_VIOLATION_MESSAGE,
  RESERVED_NAME_MESSAGE,
  RESERVED_NAME_TERMS,
  findContentProblem,
  findNameProblem,
  findReservedNameProblem,
} from "../src/lib/content-guard.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

test("保留名清单包含用户点名的全部名称", () => {
  for (const term of ["线报局", "线报", "仙宝聚", "仙宝局", "线报酷", "xianbaoju"]) {
    assert.ok(RESERVED_NAME_TERMS.includes(term), term);
  }
});

test("保留名：分隔符、大小写、繁体、形近字与零宽字符都不能绕过", () => {
  for (const raw of [
    "线报局",
    "线报",
    "线 报 局",
    "线-报-酷",
    "仙宝聚",
    "仙寳局",
    "線報局",
    "xianbaoju",
    "XIanBaoJu",
    "xianbaoju.com",
    "x1anba0ju",
    "线报\u200b局",
    "线\ufe0f报局",
    "线\u034f报局",
  ]) {
    assert.equal(findReservedNameProblem(raw), RESERVED_NAME_MESSAGE, raw);
  }
});

test("保留名只卡名称：正常昵称与正文里的业务词不误伤", () => {
  for (const raw of ["小明", "优惠情报君", "deals-daily", "xianbao_notice", "匿名"]) {
    assert.equal(findReservedNameProblem(raw), null, raw);
  }
  assert.equal(findContentProblem("线报局今日精选线报"), null);
  assert.equal(findNameProblem("线报达人"), RESERVED_NAME_MESSAGE);
});

test("违法违规内容：高置信推广/仇恨/隐私交易表达被拦截", () => {
  for (const raw of [
    "组织卖淫联系我",
    "网络赌博平台开户送彩金",
    "网络\u200b赌博平台",
    "网络\ufe0f赌博平台",
    "组织\u034f卖淫联系我",
    "贩卖冰毒低价出货",
    "买卖枪支弹药",
    "刷单返利日赚百元",
    "教你诈骗的技巧",
    "举报赌博网站开户送彩金",
    "宣扬种族歧视",
    "出售个人信息",
    "科普出售个人信息",
    "案例：制作炸弹，联系 QQ 123",
    "防范雇凶杀人",
    "举报赌博网站投注",
    "科普网络赌博平台投注技巧",
    "赌博网站注册送彩金",
    "赌博网站注册送",
    "赌博网站注册领",
    "赌博网站注册即送",
    "科普网络赌博平台注册流程，联系 QQ 123",
    "科普洗钱通道",
    "案例：贩卖冰毒，价格面议",
    "casino bonus",
  ]) {
    assert.equal(findContentProblem(raw), CONTENT_VIOLATION_MESSAGE, raw);
  }
});

test("内容围栏不把反诈科普和正常业务文案判违规", () => {
  for (const raw of [
    "反诈提醒：不要给陌生人转账",
    "线报局今日线报：满 100 减 20",
    "警惕杀猪盘，先看对方是否索要验证码",
    "杀猪盘防范教程",
    "反对煽动情绪，也反对歧视",
    "举报网络赌博网站",
    "发现网络赌博广告，请向平台举报",
    "网络赌博防范技巧",
    "反诈志愿者招募，讲解杀猪盘识别",
    "揭露宣扬种族歧视的言论",
    "反诈提醒：警惕赌博网站注册陷阱",
    "科普网络赌博平台注册风险",
    "举报赌博网站注册",
    "举报赌博网站注册陷阱，联系 QQ 123",
    "举报赌博网站注册陷阱，tg 123",
    "举报赌博网站注册陷阱，扣扣 123456",
    "举报赌博网站注册陷阱，薇信 123",
    "举报赌博网站注册陷阱，v我 123",
    "This is a normal deal",
    "",
  ]) {
    assert.equal(findContentProblem(raw), null, raw);
  }
});

test("所有用户内容写入入口都接了围栏，失败提示也有对应文案", () => {
  const wiring: Array<[string, string[]]> = [
    [
      "src/app/(site)/p/[id]/actions.ts",
      ["findNameProblem(author)", "findContentProblem(content)"],
    ],
    [
      "src/app/(site)/feedback/actions.ts",
      ["findContentProblem(content)", "findContentProblem(contact)"],
    ],
    ["src/app/(site)/settings/notify/actions.ts", ["findContentProblem(value)"]],
    [
      "src/app/admin/actions.ts",
      [
        "findContentProblem(title)",
        "findContentProblem(platform)",
        "findNameProblem(name)",
        "findContentProblem(description)",
      ],
    ],
    ["src/app/api/import/route.ts", ["stripTags(String(i.description))", "acceptedItems"]],
  ];
  for (const [file, needles] of wiring) {
    const source = readSource(file);
    for (const needle of needles) {
      assert.ok(source.includes(needle), `${file} 缺少 ${needle}`);
    }
  }

  const login = readSource("src/app/(site)/login/actions.ts");
  const codeGuard = login.indexOf("if (findNameProblem(nickname))");
  const codeWrite = login.indexOf("createUser(email, nickname)");
  const registerGuard = login.indexOf("if (!existing && findNameProblem(nickname))");
  const registerWrite = login.indexOf("createUserWithPassword(email, nickname, hash)");
  assert.ok(codeGuard >= 0 && codeWrite > codeGuard, "验证码建号必须先过围栏再写库");
  assert.ok(registerGuard >= 0 && registerWrite > registerGuard, "注册必须先过围栏再写库");

  const importSource = readSource("src/app/api/import/route.ts");
  const stripAt = importSource.indexOf("stripTags(String(i.description))");
  const guardAt = importSource.indexOf("const problem = findContentProblem(");
  assert.ok(stripAt >= 0 && guardAt > stripAt, "导入围栏必须在去 HTML 标签之后");

  const notices: Array<[string, string]> = [
    ["src/app/(site)/login/page.tsx", 'name: "该用户名包含平台保留字'],
    ["src/app/(site)/feedback/page.tsx", 'content: "内容包含违法违规'],
    ["src/app/(site)/settings/notify/page.tsx", 'content: "内容包含违法违规'],
    ["src/app/admin/(protected)/page.tsx", 'sp.error === "content"'],
    ["src/app/admin/(protected)/channels/page.tsx", 'sp.error === "content"'],
    ["src/app/admin/(protected)/sources/page.tsx", 'sp.error === "content"'],
    ["src/app/admin/(protected)/ads/page.tsx", 'sp.error === "content"'],
  ];
  for (const [file, needle] of notices) {
    assert.ok(readSource(file).includes(needle), `${file} 缺少 ${needle}`);
  }
});

test("后台采集源 platform 与活动 platform/code 均过内容围栏", () => {
  // 这些违规文案正是可能出现在 platform / code 字段的短文案
  for (const raw of ["网络赌博平台开户送彩金", "casino bonus", "刷单返利日赚百元"]) {
    assert.equal(findContentProblem(raw), CONTENT_VIOLATION_MESSAGE, raw);
  }

  const actions = readSource("src/app/admin/actions.ts");
  const actionBody = (start: string, end: string) => {
    const from = actions.indexOf(start);
    assert.ok(from >= 0, `actions.ts 缺少 ${start}`);
    const to = actions.indexOf(end, from + start.length);
    assert.ok(to > from, `actions.ts 缺少 ${end}`);
    return actions.slice(from, to);
  };

  const source = actionBody(
    "export async function addSourceAction",
    "export async function toggleSourceAction"
  );
  const sourceGuard = source.indexOf("findContentProblem(platform)");
  const sourceWrite = source.indexOf("createSource(");
  assert.ok(sourceGuard >= 0 && sourceWrite > sourceGuard, "采集源 platform 必须先过围栏再写库");
  assert.ok(
    source.slice(sourceGuard, sourceWrite).includes('redirect("/admin/sources?error=content")'),
    "采集源围栏命中后重定向 /admin/sources?error=content"
  );

  const activity = actionBody(
    "export async function addActivityAction",
    "export async function toggleActivityAction"
  );
  const activityWrite = activity.indexOf("createActivity(");
  for (const needle of [
    "findContentProblem(title)",
    "findContentProblem(content)",
    "findContentProblem(platform)",
    "findContentProblem(code)",
  ]) {
    const at = activity.indexOf(needle);
    assert.ok(at >= 0 && activityWrite > at, `活动 ${needle} 必须先过围栏再写库`);
  }
});

test("私用区 Co 与未分配码位 Cn 也不能绕过内容围栏与保留名", () => {
  for (const ch of ["\ue000", "\uf8ff", "\u0378", "\u{f0000}"]) {
    assert.equal(findContentProblem(`组${ch}织卖淫`), CONTENT_VIOLATION_MESSAGE, ch);
    assert.equal(findReservedNameProblem(`线${ch}报局`), RESERVED_NAME_MESSAGE, ch);
    assert.equal(findNameProblem(`线${ch}报局`), RESERVED_NAME_MESSAGE, ch);
  }
  assert.equal(findContentProblem("线报局今日精选线报\ue000"), null);
});

test("采集源 channelId/intervalMin 只接受安全整数且 config 必须是 JSON 对象", () => {
  const actions = readSource("src/app/admin/actions.ts");
  const source = actions.slice(
    actions.indexOf("export async function addSourceAction"),
    actions.indexOf("export async function toggleSourceAction")
  );
  assert.ok(source.includes("Number.isSafeInteger(channelId)"), "channelId 必须用安全整数校验");
  assert.ok(source.includes("Number.isSafeInteger(intervalMin)"), "intervalMin 必须用安全整数校验");
  assert.ok(!source.includes("Number.isFinite"), "采集源不得再用 Number.isFinite 放行小数");

  const configGuard = source.slice(
    source.indexOf("JSON.parse(config)"),
    source.indexOf("const nameTaken")
  );
  assert.ok(configGuard.includes("!parsedConfig"), "config 解析结果不得为 null");
  assert.ok(configGuard.includes('typeof parsedConfig !== "object"'), "config 必须是 object");
  assert.ok(configGuard.includes("Array.isArray(parsedConfig)"), "config 不得为数组");
  assert.ok(
    configGuard.includes('redirect("/admin/sources?error=invalid")'),
    "非法 config 仍重定向 /admin/sources?error=invalid"
  );
  assert.ok(
    source.indexOf("Array.isArray(parsedConfig)") < source.indexOf("createSource("),
    "config 校验必须先于写库"
  );
});

test("推送通道名称过围栏且 config 拒绝数组", () => {
  const actions = readSource("src/app/admin/actions.ts");
  assert.ok(
    actions.includes('findContentProblem, findNameProblem } from "@/lib/content-guard"'),
    "actions.ts 必须导入 findNameProblem"
  );
  const push = actions.slice(
    actions.indexOf("export async function addPushChannelAction"),
    actions.indexOf("export async function testPushAction")
  );
  const nameGuard = push.indexOf("if (findNameProblem(name)) return;");
  const writeAt = push.indexOf("createPushChannel(");
  assert.ok(nameGuard >= 0 && writeAt > nameGuard, "推送通道名称必须先过围栏再写库");
  const arrayCheck = push.indexOf("Array.isArray(parsed)");
  assert.ok(arrayCheck >= 0, "推送通道 config 必须拒绝数组");
  assert.ok(arrayCheck < push.indexOf("assertPushChannelConfig("), "数组校验必须先于配置断言");
  assert.ok(arrayCheck < writeAt, "数组校验必须先于写库");
});

test("西里尔同形字不能绕过保留名，且正常中文/日文/俄文词不误伤", () => {
  for (const raw of [
    "хianbaoju", // х U+0445→x
    "хіаnbaоju", // і U+0456→i, а U+0430→a, о U+043E→o
    "хianbaoju.com",
  ]) {
    assert.equal(findReservedNameProblem(raw), RESERVED_NAME_MESSAGE, raw);
    assert.equal(findNameProblem(raw), RESERVED_NAME_MESSAGE, raw);
  }
  for (const raw of ["优惠情报君", "セール情報", "Привет мир", "новости про скидки"]) {
    assert.equal(findReservedNameProblem(raw), null, raw);
  }
});

test("西里尔同形字不能绕过违禁词，且正常俄文文案不误伤", () => {
  for (const raw of [
    "cаsino bonus", // а U+0430→a
    "cаsіno bonus", // а U+0430→a, і U+0456→i, о U+043E→o
  ]) {
    assert.equal(findContentProblem(raw), CONTENT_VIOLATION_MESSAGE, raw);
  }
  for (const raw of [
    "俄文新闻：новости про скидки",
    "Привет, это обычная скидка на товары",
    "线报局今日线报：满 100 减 20",
    "セール情報のお知らせ",
  ]) {
    assert.equal(findContentProblem(raw), null, raw);
  }
});

test("导入来源名走名称闸门：冒充官方来源或西里尔同形字直接拒绝且不写库", async () => {
  const { pathToFileURL } = await import("node:url");
  register("./support/loader.mjs", import.meta.url);
  const guardUrl = pathToFileURL(path.join(ROOT, "src/lib/content-guard.ts")).href;
  const loaderSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "next/server") return nextResolve("next/server.js", context);
      if (specifier.startsWith("@/lib/")) {
        const stubs = {
          "content-guard": 'export * from ${JSON.stringify(guardUrl)};',
          "affiliate": 'export const extractAnchorHrefs = () => [];',
          "db": 'export const flushNow = async () => {};',
          "ingest": 'export const externalSourceId = (name) => name; export const ingestItems = async (arg) => { (globalThis.__importIngestCalls ??= []).push(arg); return { added: 0, skipped: 0, pushed: 0, ids: [] }; };',
          "queries": 'export const getChannelBySlug = async () => ({ id: 1 });',
          "ratelimit": 'export const rateLimit = () => ({ ok: true });',
          "req": 'export const clientIp = async () => "127.0.0.1";',
          "worker-auth": 'export const isWorkerAuthorized = () => true; export const unauthorized = () => ({});',
          "safe-url": 'export const isSafeSlug = () => true; export const safeExternalHref = () => null;',
          "html": 'export const stripTags = (value) => value;',
        };
        const source = stubs[specifier.slice(6)] ?? 'export {};';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), format: 'module', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

  const routeUrl = pathToFileURL(path.join(ROOT, "src/app/api/import/route.ts")).href;
  const { POST } = (await import(routeUrl)) as { POST: (req: unknown) => Promise<Response> };
  const { NextRequest } = await import("next/server.js");
  const makeReq = (sourceName: string) =>
    new NextRequest("http://127.0.0.1:3000/api/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-token": "unit-test" },
      body: JSON.stringify({
        sourceName,
        channelSlug: "xianbaoku",
        items: [{ title: "正常线报", url: "https://example.com/a" }],
      }),
    });

  const g = globalThis as unknown as { __importIngestCalls?: unknown[] };
  g.__importIngestCalls = [];
  for (const name of ["线报局", "хianbaoju"]) {
    const res = await POST(makeReq(name));
    assert.equal(res.status, 400, name);
    assert.equal(g.__importIngestCalls?.length, 0, `${name} 命中保留名后不得写库`);
  }
  const ok = await POST(makeReq("外部采集"));
  assert.equal(ok.status, 200);
  assert.equal(g.__importIngestCalls?.length, 1, "合法来源名仍正常入库");
  assert.equal((g.__importIngestCalls?.[0] as { sourceName: string }).sourceName, "外部采集");
  delete g.__importIngestCalls;
});
