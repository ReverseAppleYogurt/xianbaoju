/**
 * 访客执行证明 / 交互真人 UV / 机房网段标记（2027-01-01）回归：
 * 1) 令牌签发与校验（TTL、时钟偏差、篡改、绑定 visitor_key）；
 * 2) /api/events 的 view_confirm / engage 必须持有效令牌，且 visitor_key 与 pageview 同源；
 * 3) statOverview 新口径 todayUvConfirmed / todayUvHuman / todayUvIdc 的 SQL 语义与兜底；
 * 4) IDC 网段清单命中（实测腾讯云样本）与普通家宽不误标；
 * 5) 接线源码契约（proxy 下发令牌 cookie + idc 标记、站点布局挂载 tracker、后台两处卡片）。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./support/loader.mjs", import.meta.url);

import {
  issueVisitorToken,
  verifyVisitorToken,
  sanitizeVisitorRisk,
  riskExtra,
  isCleanRiskExtra,
  VISITOR_CONFIRM_COOKIE,
  VISITOR_CONFIRM_TTL_MS,
  RISK_WEBDRIVER,
  RISK_NO_CPU,
  RISK_ZERO_SCREEN,
  RISK_SOFTWARE_GL,
} from "../src/lib/visitor-proof.ts";
import { idcProviderOf, isIdcIp, IDC_RANGES } from "../src/lib/idc-ranges.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-vproof-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const fixedIp = { value: "203.0.113.9" };
const savedEnv: Record<string, string | undefined> = {};

type DbModule = typeof import("../src/lib/db.ts");
type StatModule = typeof import("../src/lib/stat.ts");
type RouteModule = typeof import("../src/app/api/events/route.ts");
let db: DbModule;
let stat: StatModule;
let route: RouteModule;
let NextRequestCtor: typeof import("next/server.js").NextRequest;

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

before(async () => {
  for (const key of [
    "DB_PATH",
    "SEED_DEMO",
    "STAT_VISITOR_SALT",
    "ADMIN_SECRET",
    "ADMIN_ALLOWED_IPS",
    "TRUST_PROXY",
    "TZ_OFFSET",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.ADMIN_ALLOWED_IPS;
  delete process.env.TZ_OFFSET;
  process.env.STAT_VISITOR_SALT = "test-visitor-salt";
  delete process.env.ADMIN_SECRET;
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const lib = (name: string) => pathToFileURL(path.join(ROOT, "src", "lib", `${name}.ts`)).href;
  const loader = `
    const libMap = { stat: ${JSON.stringify(lib("stat"))}, "stat-collect": ${JSON.stringify(lib("stat-collect"))},
      "stat-dimensions": ${JSON.stringify(lib("stat-dimensions"))}, ratelimit: ${JSON.stringify(lib("ratelimit"))},
      "visitor-proof": ${JSON.stringify(lib("visitor-proof"))}, "idc-ranges": ${JSON.stringify(lib("idc-ranges"))} };
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "next/server") return nextResolve("next/server.js", context);
      if (specifier === "@/lib/req") {
        return { url: "data:text/javascript," + encodeURIComponent('export const clientIp = async () => "203.0.113.9";'), format: "module", shortCircuit: true };
      }
      if (specifier === "@/lib/queries") {
        return { url: "data:text/javascript," + encodeURIComponent('export const getPost = async (id) => (Number(id) === 1 ? { id: 1 } : null);'), format: "module", shortCircuit: true };
      }
      if (specifier.startsWith("@/lib/")) {
        const name = specifier.slice("@/lib/".length);
        const url = libMap[name];
        if (!url) throw new Error("unmapped alias " + specifier);
        return { url, format: "module", shortCircuit: true };
      }
      try {
        return await nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith(".") && !/\\.[cm]?[jt]sx?$/.test(specifier)) {
          return nextResolve(specifier + ".ts", context);
        }
        throw error;
      }
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loader)}`);

  db = await import("../src/lib/db.ts");
  stat = await import("../src/lib/stat.ts");
  const nextServer = await import("next/server.js");
  NextRequestCtor = nextServer.NextRequest;
  route = await import("../src/app/api/events/route.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
}

// ---------------- 纯函数：令牌 ----------------

test("访客令牌：签发可校验、TTL 内有效、过期/未来偏差/篡改/换 key 一律拒绝", () => {
  const t0 = Date.now();
  const token = issueVisitorToken("vk-1", t0);
  assert.ok(token.length > 10 && token.includes("."));
  assert.ok(!token.includes("vk-1"), "令牌不得包含 visitorKey 原文");
  assert.equal(verifyVisitorToken(token, "vk-1", t0), true);
  assert.equal(verifyVisitorToken(token, "vk-1", t0 + VISITOR_CONFIRM_TTL_MS - 1000), true);
  assert.equal(
    verifyVisitorToken(token, "vk-1", t0 + VISITOR_CONFIRM_TTL_MS + 1000),
    false,
    "过期拒绝"
  );
  assert.equal(verifyVisitorToken(token, "vk-1", t0 - 120_000), false, "签发时间过远未来拒绝");
  assert.equal(verifyVisitorToken(token, "vk-2", t0), false, "不同 visitorKey 拒绝");
  const dot = token.indexOf(".");
  const tampered = `${token.slice(0, dot + 1)}${token[dot + 1] === "0" ? "1" : "0"}${token.slice(dot + 2)}`;
  assert.equal(verifyVisitorToken(tampered, "vk-1", t0), false, "篡改签名拒绝");
  assert.equal(verifyVisitorToken("", "vk-1", t0), false);
  assert.equal(verifyVisitorToken(undefined, "vk-1", t0), false);
  assert.equal(verifyVisitorToken(`${token.split(".")[0]}.${"0".repeat(32)}`, "vk-1", t0), false);
});

test("风险位：客户端输入被掩码到已知 4 位，extra 编码 r<risk> 可逆判", () => {
  assert.equal(sanitizeVisitorRisk(0), 0);
  assert.equal(sanitizeVisitorRisk(RISK_WEBDRIVER | RISK_NO_CPU), 3);
  assert.equal(sanitizeVisitorRisk(0xffff), 15);
  // 掩码覆盖 4 个已知位（1|2|4|8=15），未使用位被丢弃
  assert.equal(RISK_WEBDRIVER | RISK_NO_CPU | RISK_ZERO_SCREEN | RISK_SOFTWARE_GL, 15);
  assert.equal(sanitizeVisitorRisk(-5), 0);
  assert.equal(sanitizeVisitorRisk("abc"), 0);
  assert.equal(sanitizeVisitorRisk(undefined), 0);
  assert.equal(riskExtra(0), "r0");
  assert.equal(riskExtra(8), "r8");
  assert.equal(riskExtra(0xff), "r15", "高位被掩码丢弃");
  assert.equal(riskExtra(999), "r7", "999 & 15 = 7，未使用位被丢弃");
  assert.equal(isCleanRiskExtra("r0"), true);
  assert.equal(isCleanRiskExtra("r1"), false);
  assert.equal(isCleanRiskExtra(""), false);
});

// ---------------- 纯函数：IDC 网段 ----------------

test("IDC 网段：实测腾讯云样本命中，普通家宽/非法输入不误标", () => {
  // 2027-01-01 生产诊断 top IP 中出现的腾讯云样本
  for (const ip of [
    "81.71.98.254",
    "129.204.105.50",
    "43.139.146.212",
    "106.52.249.139",
    "106.55.255.207",
    "118.89.49.150",
    "140.143.94.125",
    "42.194.225.248",
    "183.60.225.221",
  ]) {
    assert.equal(idcProviderOf(ip), "tencent-cloud", ip);
    assert.equal(isIdcIp(ip), true, ip);
  }
  assert.equal(idcProviderOf("47.96.1.1"), "aliyun");
  assert.equal(idcProviderOf("104.131.1.1"), "digitalocean");
  // 普通来源不误标（生产同批出现过的运营商段）
  for (const ip of ["120.35.245.82", "180.97.39.1", "220.196.160.1", "113.64.1.1", "122.8.45.1"]) {
    assert.equal(idcProviderOf(ip), "", ip);
  }
  assert.equal(idcProviderOf(""), "");
  assert.equal(idcProviderOf("not-an-ip"), "");
  assert.equal(idcProviderOf("240e:3b7:1::1"), "");
  assert.ok(IDC_RANGES.length >= 20);
  for (const { cidr } of IDC_RANGES) {
    assert.match(cidr, /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/);
  }
});

// ---------------- /api/events 执行证明 ----------------

function proofRequest(
  body: Record<string, unknown>,
  token?: string
): InstanceType<typeof NextRequestCtor> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": CHROME_UA,
  };
  if (token) headers.cookie = `${VISITOR_CONFIRM_COOKIE}=${token}`;
  return new NextRequestCtor("http://127.0.0.1:3000/api/events", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("/api/events：view_confirm/engage 无有效令牌或非白名单路径时静默忽略（200 ignored 且不落库）；有效令牌落库且 visitor_key 与 pageview 同源", async () => {
  await freshDb();
  const day = stat.todayStamp().slice(0, 10);
  const visitorKey = stat.makePageviewVisitorKey({ ip: fixedIp.value, device: "desktop", day });
  const validToken = issueVisitorToken(visitorKey);
  const wrongToken = issueVisitorToken("some-other-visitor");

  // 无令牌 / 错令牌 / 非白名单路径 → 静默忽略（200 ignored，绝不返回 4xx 让浏览器控制台报错），
  // 且没有任何 view_confirm/engage 行
  const noToken = await route.POST(proofRequest({ kind: "view_confirm", path: "/", risk: 0 }));
  assert.equal(noToken.status, 200);
  assert.equal(((await noToken.json()) as { ignored?: boolean }).ignored, true);
  const badToken = await route.POST(
    proofRequest({ kind: "view_confirm", path: "/", risk: 0 }, wrongToken)
  );
  assert.equal(badToken.status, 200);
  assert.equal(((await badToken.json()) as { ignored?: boolean }).ignored, true);
  const badPath = await route.POST(
    proofRequest({ kind: "view_confirm", path: "/wp-login.php", risk: 0 }, validToken)
  );
  assert.equal(badPath.status, 200);
  assert.equal(((await badPath.json()) as { ignored?: boolean }).ignored, true);
  assert.equal(
    Number((await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM stat_events"))?.c ?? -1),
    0,
    "被拒请求不得写入任何事件"
  );

  // 有效令牌：view_confirm 写入 extra='r0'，engage 写入空 extra
  const ok1 = await route.POST(
    proofRequest({ kind: "view_confirm", path: "/p/12", risk: 0 }, validToken)
  );
  assert.equal(ok1.status, 200);
  const ok2 = await route.POST(proofRequest({ kind: "engage", path: "/p/12" }, validToken));
  assert.equal(ok2.status, 200);
  const rows = await db.all<{
    kind: string;
    path: string;
    visitor_key: string;
    target_type: string;
    target_id: number;
    extra: string;
  }>(
    "SELECT kind, path, visitor_key, target_type, target_id, extra FROM stat_events ORDER BY rowid"
  );
  assert.equal(rows.length, 2);
  assert.equal(
    rows[0].kind,
    "view_confirm",
    "KINDS 白名单必须包含 view_confirm，否则会被降级成 pageview"
  );
  assert.equal(rows[0].extra, "r0");
  assert.equal(rows[0].visitor_key, visitorKey, "确认事件 visitor_key 必须与 pageview 同源");
  assert.equal(rows[0].target_type, "post");
  assert.equal(rows[0].target_id, 12);
  assert.equal(rows[1].kind, "engage");
  assert.equal(rows[1].visitor_key, visitorKey);

  // 风险位上报也落库（r8），由统计侧过滤
  const ok3 = await route.POST(
    proofRequest({ kind: "view_confirm", path: "/", risk: RISK_SOFTWARE_GL }, validToken)
  );
  assert.equal(ok3.status, 200);
  const risky = await db.one<{ extra: string }>(
    "SELECT extra FROM stat_events WHERE kind='view_confirm' AND path='/' ORDER BY id DESC LIMIT 1"
  );
  assert.equal(risky?.extra, "r8");
});

test("/api/events：dwell/ui_click 的 visitor_key 统一为与 pageview 同源的设备大类派生", async () => {
  await freshDb();
  const day = stat.todayStamp().slice(0, 10);
  const unified = stat.makePageviewVisitorKey({ ip: fixedIp.value, device: "desktop", day });
  const legacyFullUa = stat.makeVisitorKey({ ip: fixedIp.value, ua: CHROME_UA, day });
  assert.notEqual(unified, legacyFullUa, "前提：旧全 UA 派生确实与 pageview 不同源");

  const dwell = await route.POST(proofRequest({ kind: "dwell", postId: 1 }));
  assert.equal(dwell.status, 200);
  const click = await route.POST(proofRequest({ kind: "ui_click", path: "/", grid: 5, el: "a" }));
  assert.equal(click.status, 200);
  const rows = await db.all<{ kind: string; visitor_key: string }>(
    "SELECT kind, visitor_key FROM stat_events ORDER BY rowid"
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "dwell");
  assert.equal(rows[0].visitor_key, unified, "dwell 必须使用与 pageview 同源的 visitor_key");
  assert.equal(rows[1].kind, "ui_click");
  assert.equal(rows[1].visitor_key, unified, "ui_click 必须使用与 pageview 同源的 visitor_key");
});

// ---------------- statOverview 新口径 ----------------

async function insertEvent(over: Partial<Parameters<StatModule["recordStat"]>[0]>): Promise<void> {
  await stat.recordStat({
    kind: "pageview",
    targetType: "site",
    targetId: 0,
    path: "/",
    channelSlug: "",
    visitorKey: "vk",
    sourceType: "direct",
    source: "",
    region: "test-region",
    ...over,
  });
}

test("statOverview 新口径：confirmed / human / idc 逐条按定义计数，旧 PV/UV/clean 口径不变", async () => {
  await freshDb();
  // A：JS 确认(r0) + 交互 + 非机房 → confirmed & human
  await insertEvent({ kind: "pageview", visitorKey: "vkA" });
  await insertEvent({ kind: "view_confirm", visitorKey: "vkA", extra: "r0" });
  await insertEvent({ kind: "engage", visitorKey: "vkA" });
  // B：JS 确认(r0) 但无任何交互 → confirmed，不计 human
  await insertEvent({ kind: "pageview", visitorKey: "vkB" });
  await insertEvent({ kind: "view_confirm", visitorKey: "vkB", extra: "r0" });
  // C：JS 确认 + 交互，但来源是机房（pageview extra='idc'）→ confirmed，不计 human，计入 idc
  await insertEvent({ kind: "pageview", visitorKey: "vkC", extra: "idc" });
  await insertEvent({ kind: "view_confirm", visitorKey: "vkC", extra: "r0" });
  await insertEvent({
    kind: "dwell",
    targetType: "post",
    targetId: 1,
    path: "/p/1",
    visitorKey: "vkC",
  });
  // D：有环境风险位（软件渲染 r8）+ 交互 → 不计 confirmed / human
  await insertEvent({ kind: "pageview", visitorKey: "vkD" });
  await insertEvent({ kind: "view_confirm", visitorKey: "vkD", extra: "r8" });
  await insertEvent({ kind: "engage", visitorKey: "vkD" });
  // E：只发 pageview，无任何 JS 确认 —— 典型只发 HTTP 的脚本
  await insertEvent({ kind: "pageview", visitorKey: "vkE" });

  const overview = await stat.statOverview();
  assert.equal(overview.todayPv, 5, "PV 仍只统计 pageview");
  assert.equal(overview.todayUv, 5, "UV 仍只统计 pageview");
  assert.equal(overview.todayUvConfirmed, 3, "A/B/C 的 r0 确认计入，D 有风险位、E 无确认不计");
  assert.equal(overview.todayUvHuman, 1, "只有 A 同时满足确认+交互+非机房");
  assert.equal(overview.todayUvIdc, 1, "只有 C 的 pageview 被标记 idc");

  // 查询异常兜底：新字段也必须补 0，不让后台 500
  await db.run("DROP TABLE stat_events");
  const fallback = await stat.statOverview();
  assert.equal(fallback.todayUvConfirmed, 0);
  assert.equal(fallback.todayUvHuman, 0);
  assert.equal(fallback.todayUvIdc, 0);
  assert.equal(fallback.todayUvClean, 0);
  await freshDb();
});

// ---------------- 接线源码契约 ----------------

test("接线守卫：proxy 下发短期令牌 cookie 与 idc 标记，站点布局挂载 VisitConfirmTracker，后台两处展示新卡片", () => {
  const proxy = read("src/proxy.ts");
  assert.match(proxy, /issueVisitorToken\(visitorKey\)/, "proxy 必须用已派生 visitorKey 签发令牌");
  assert.match(
    proxy,
    /res\.cookies\.set\(\s*VISITOR_CONFIRM_COOKIE/,
    "必须通过响应 cookie 下发令牌"
  );
  assert.match(proxy, /httpOnly:\s*true/, "令牌 cookie 必须 HttpOnly");
  assert.match(proxy, /sameSite:\s*"lax"/);
  assert.match(proxy, /extra:\s*isIdcIp\(ip\) \? "idc" : ""/, "pageview 必须写入机房来源标记");
  assert.match(
    proxy,
    /collectPageview\(req, pathname, res, isHttps\)/,
    "调用点必须传入响应与协议以设置 cookie"
  );

  const layout = read("src/app/(site)/layout.tsx");
  assert.match(layout, /import VisitConfirmTracker from "@\/components\/visit-confirm-tracker"/);
  assert.match(layout, /<VisitConfirmTracker \/>/, "站点布局必须渲染执行证明追踪组件");

  const tracker = read("src/components/visit-confirm-tracker.tsx");
  assert.match(tracker, /kind:\s*"view_confirm"/);
  assert.match(tracker, /kind:\s*"engage"/);
  assert.match(tracker, /pointerdown/);
  assert.match(tracker, /webdriver/, "必须探测 webdriver 风险位");
  assert.match(tracker, /WEBGL_debug_renderer_info/, "必须探测软件渲染风险位");

  const api = read("src/app/api/events/route.ts");
  assert.match(api, /verifyVisitorToken\(token, visitorKey\)/, "执行证明接口必须校验令牌");
  assert.match(api, /ignored:\s*true/, "执行证明校验失败必须静默忽略（不回 4xx）");
  assert.match(api, /makePageviewVisitorKey\(/, "访客键必须与 pageview 同源派生");
  assert.match(api, /riskExtra\(sanitizeVisitorRisk\(body\.risk\)\)/);
  assert.match(api, /kind === "view_confirm" \|\| kind === "engage"/);

  for (const rel of [
    "src/app/admin/(protected)/analytics/page.tsx",
    "src/app/admin/(protected)/page.tsx",
  ]) {
    const src = read(rel);
    assert.match(src, /todayUvConfirmed/, `${rel} 必须展示 JS 确认 UV`);
    assert.match(src, /todayUvHuman/, `${rel} 必须展示交互真人 UV`);
    assert.match(src, /todayUvIdc/, `${rel} 必须展示机房 IP UV`);
    assert.ok(src.includes("今日真人 UV（已排除爬虫/异常）"), `${rel} 既有卡片标题不得删改`);
  }

  const pkg = JSON.parse(read("package.json")) as { scripts?: { test?: string } };
  assert.ok(
    (pkg.scripts?.test ?? "").includes("tests/visitor-proof.test.ts"),
    "新测试必须登记进 package.json 的 test 清单（否则 check-test-coverage 红且 CI 不跑）"
  );
});
