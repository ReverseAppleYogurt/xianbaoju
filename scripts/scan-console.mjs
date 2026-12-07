#!/usr/bin/env node
/**
 * 浏览器控制台扫描（零依赖，走 Chrome DevTools Protocol）
 *
 *   node scripts/scan-console.mjs
 *   node scripts/scan-console.mjs --base=http://localhost:3000 --routes=/,/p/1,/rank/1h
 *   CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node scripts/scan-console.mjs
 *
 * 默认探针里的详情/频道地址在运行时从首页 HTML 取真实链接；演示数据清理后
 * 不再依赖硬编码的 /p/1、/c/yaya。显式 --routes 完全绕过探测。
 *
 * 捕获：未捕获异常（含堆栈）、console.error、网络加载失败（排除 favicon）。
 * 有错误时退出码 1，方便接 CI。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const arg = (name, fallback = "") => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const i = hit.indexOf("=");
  return i === -1 ? "true" : hit.slice(i + 1);
};

const BASE = arg("base", "http://localhost:3000").replace(/\/$/, "");
const ROUTES_ARG = arg("routes", "");
const EXPLICIT_ROUTES = ROUTES_ARG
  ? ROUTES_ARG.split(",")
      .map((r) => r.trim())
      .filter(Boolean)
  : null;

/** 默认探针模板：动态位在运行时由首页真实链接替换，不再写死演示数据 id/slug。 */
export const DEFAULT_ROUTE_TEMPLATES = [
  "/",
  "__POST_ROUTE__",
  "__CHANNEL_ROUTE__",
  "/rank/1h",
  "/search?q=%E7%BA%B8%E5%B7%BE",
  "/nav",
  "/settings/notify",
  "/nope-404",
];

/**
 * 从首页 SSR HTML 取第一条真实帖子/频道链接。
 * 只读 href 属性：JSON-LD、预取脚本里的绝对 URL 不会混入探针；
 * 纯函数便于单测，扫描器不读 data/** 也不猜 id。
 */
export function extractHomeRoutes(html) {
  const source = String(html ?? "");
  const post = /href="\/p\/(\d+)"/.exec(source)?.[0] ?? "";
  const channel = /href="\/c\/([A-Za-z0-9_-]+)"/.exec(source)?.[0] ?? "";
  return { post: post.slice(6, -1), channel: channel.slice(6, -1) };
}

/** 把模板里的动态位替换成真实链接；缺项直接丢弃，由调用方告警跳过。 */
export function resolveDefaultRoutes(html) {
  const { post, channel } = extractHomeRoutes(html);
  const routes = DEFAULT_ROUTE_TEMPLATES.map((route) => {
    if (route === "__POST_ROUTE__") return post;
    if (route === "__CHANNEL_ROUTE__") return channel;
    return route;
  }).filter(Boolean);
  return { routes, post, channel };
}

/** 默认路由需要先问首页要真实数据；显式 --routes 时不发这次请求。 */
export async function discoverDefaultRoutes(base) {
  const res = await fetch(`${base}/`, {
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "text/html" },
  });
  if (!res.ok) throw new Error(`首页探测失败：HTTP ${res.status}`);
  return resolveDefaultRoutes(await res.text());
}

const PORT = Number(arg("port", "9333"));
const COOKIE = arg("cookie", ""); // 形如 zh_admin=xxx，用于扫描后台
const VIEWPORT = arg("viewport", "desktop");

const CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

const RETRY_DELAYS_MS = [200, 500, 1000];
const PENDING_DIR = path.join(os.tmpdir(), "ciying-scan-pending");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRetryableFsError(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return code === "EBUSY" || code === "EPERM";
}

/**
 * 删除临时 profile；Windows/Edge 仍持有句柄时 EBUSY/EPERM 做有界退避。
 * rm/delay 可注入，便于单测，不碰真实文件系统。
 * @param {string} target
 * @param {{
 *   rm?: (target: string, options: { recursive: boolean; force: boolean }) => void,
 *   delays?: readonly number[],
 *   delay?: (ms: number) => Promise<void>,
 *   isRetryable?: (error: unknown) => boolean,
 * }} [options]
 */
export async function rmWithRetry(target, options = {}) {
  const {
    rm = fs.rmSync,
    delays = RETRY_DELAYS_MS,
    delay = sleep,
    isRetryable = isRetryableFsError,
  } = options;

  for (let attempt = 1; ; attempt++) {
    try {
      rm(target, { recursive: true, force: true });
      return { ok: true, attempts: attempt, error: null };
    } catch (error) {
      if (!isRetryable(error) || attempt > delays.length) {
        return { ok: false, attempts: attempt, error };
      }
      await delay(delays[attempt - 1]);
    }
  }
}

/** 业务错误数决定退出码；profile 清理失败只 warn，绝不改写它。 */
export function consoleScanExitCode(blockingErrors) {
  return blockingErrors === 0 ? 0 : 1;
}

/**
 * 退避后仍被占用的 profile 移入待删队列，避免 %TEMP% 顶层持续堆积。
 * 连 rename 都失败时保留原路径，交给告警里的路径人工回收。
 */
export function queueFailedProfile(target, options = {}) {
  const {
    rename = fs.renameSync,
    mkdir = fs.mkdirSync,
    now = Date.now,
    dir = PENDING_DIR,
  } = options;
  try {
    mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${path.basename(target)}-${now()}`);
    rename(target, dest);
    return { ok: true, path: dest };
  } catch {
    return { ok: false, path: target };
  }
}

/** 启动时清理上次残留；仍被占用的留到下次，不影响本次业务退出码。 */
export async function sweepPendingProfiles(options = {}) {
  const {
    dir = PENDING_DIR,
    readDir = fs.readdirSync,
    rm = fs.rmSync,
    delays = [],
    delay = sleep,
    isRetryable = isRetryableFsError,
  } = options;
  const result = { cleaned: [], failed: [] };
  let entries;
  try {
    entries = readDir(dir);
  } catch {
    return result;
  }
  for (const name of entries) {
    const target = path.join(dir, name);
    const cleanup = await rmWithRetry(target, { rm, delays, delay, isRetryable });
    (cleanup.ok ? result.cleaned : result.failed).push(target);
  }
  return result;
}

/** 先让 WebSocket 正常关闭，避免浏览器句柄尚未释放就删 profile。 */
async function closeWebSocket(ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    ws.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.close();
  });
}

async function stopChrome(chrome) {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  try {
    chrome.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
  await Promise.race([exited, sleep(2000)]);
}

async function main() {
  const chromePath = CANDIDATES.find((p) => fs.existsSync(p));
  if (!chromePath) {
    console.error("找不到 Chrome，请设置 CHROME_PATH");
    process.exit(2);
  }

  let routes = EXPLICIT_ROUTES;
  if (!routes) {
    try {
      const found = await discoverDefaultRoutes(BASE);
      routes = found.routes;
      if (!found.post || !found.channel) {
        console.warn(
          `[scan-console] 首页暂无真实帖子/频道链接，跳过对应探针：post=${found.post || "无"} channel=${found.channel || "无"}`
        );
      } else {
        console.log(`[scan-console] 默认探针来自首页真实数据：${found.post} / ${found.channel}`);
      }
    } catch (error) {
      console.error(`[scan-console] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(2);
    }
  }

  const swept = await sweepPendingProfiles();
  if (swept.cleaned.length) {
    console.log(`[scan-console] 已清理上次残留 profile ${swept.cleaned.length} 个`);
  }
  if (swept.failed.length) {
    console.warn(
      `[scan-console] 待删 profile 仍被占用 ${swept.failed.length} 个：${swept.failed.join(", ")}`
    );
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ciying-scan-"));
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      "--window-size=1440,1100",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  async function getTarget() {
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === "page");
        if (page) return page;
      } catch {
        /* 等待 Chrome 起来 */
      }
      await sleep(300);
    }
    return null;
  }

  const target = await getTarget();
  if (!target) {
    await stopChrome(chrome);
    console.error("Chrome 启动失败");
    process.exit(2);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));

  let seq = 0;
  const pending = new Map();
  let events = [];

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    } else if (msg.method) {
      events.push(msg);
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Network.enable");
  await send("Page.enable");

  if (VIEWPORT === "mobile") {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    });
    await send("Emulation.setUserAgentOverride", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
  }

  if (COOKIE) {
    const idx = COOKIE.indexOf("=");
    const name = COOKIE.slice(0, idx);
    const value = COOKIE.slice(idx + 1);
    await send("Network.setCookie", { name, value, url: BASE, path: "/" });
  }

  let blocking = 0;
  const requestUrls = new Map();

  for (const route of routes) {
    events = [];
    await send("Page.navigate", { url: `${BASE}${route}` });
    await sleep(4500);

    const found = [];
    requestUrls.clear();

    for (const ev of events) {
      if (ev.method === "Network.requestWillBeSent") {
        requestUrls.set(ev.params.requestId, ev.params.request.url);
      }
      if (ev.method === "Runtime.exceptionThrown") {
        const d = ev.params.exceptionDetails;
        found.push({
          kind: "exception",
          text: d.exception?.description?.split("\n")[0] || d.text,
          at: (d.stackTrace?.callFrames || [])
            .slice(0, 4)
            .map(
              (f) => `${f.functionName || "<anon>"} ${f.url.replace(BASE, "")}:${f.lineNumber + 1}`
            )
            .join(" <- "),
        });
      }
      if (ev.method === "Runtime.consoleAPICalled" && ev.params.type === "error") {
        found.push({
          kind: "console.error",
          text: ev.params.args
            .map((a) => a.value ?? a.description ?? a.type)
            .join(" ")
            .slice(0, 240),
        });
      }
      if (ev.method === "Network.loadingFailed") {
        const p = ev.params;
        found.push({
          kind: "network",
          text: (p.errorText || "failed") + " " + (requestUrls.get(p.requestId) || ""),
        });
      }
      if (ev.method === "Network.responseReceived") {
        const { response } = ev.params;
        if (response.status >= 400 && response.status !== 304) {
          found.push({
            kind: `http-${response.status}`,
            text: response.url,
          });
        }
      }
    }

    const usable = found.filter((f) => {
      if (/favicon\.ico|ERR_ABORTED/.test(f.text)) return false;
      // 404 页面本身就是 404 响应，不算缺陷
      if (route === "/nope-404" && String(f.kind).startsWith("http-4")) return false;
      return true;
    });
    blocking += usable.length;

    console.log(`${route}  errors=${usable.length}`);
    for (const f of usable) {
      console.log(`   [${f.kind}] ${f.text}`);
      if (f.at) console.log(`      ${f.at}`);
    }
  }

  await closeWebSocket(ws);
  await stopChrome(chrome);
  const cleanup = await rmWithRetry(profile);
  if (!cleanup.ok) {
    const code =
      cleanup.error && typeof cleanup.error === "object" ? cleanup.error.code : "unknown";
    const queued = queueFailedProfile(profile);
    const where = queued.ok
      ? `已移入待删队列 ${queued.path}`
      : `目录仍在 ${queued.path}（rename 也失败，需人工回收）`;
    console.warn(
      `[scan-console] 临时 profile 清理失败（${code ?? "unknown"}，重试 ${cleanup.attempts} 次）；${where}；业务错误计数保持 ${blocking}`
    );
  }

  console.log(`\n${blocking === 0 ? "✓ 无控制台错误" : `✗ ${blocking} 个错误`}`);
  process.exit(consoleScanExitCode(blocking));
}

// 被单测 import 时只暴露纯函数，不启动浏览器/不改进程退出码。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
