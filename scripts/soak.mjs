#!/usr/bin/env node
/**
 * 稳定性压测（soak）：持续打接口 + 周期性开关 SSE，观察内存与连接泄漏。
 *
 *   npm run soak -- --duration=180 --spawn
 *   node scripts/soak.mjs --base=http://127.0.0.1:3000 --duration=7200
 *
 * 判定：有请求错误、SSE 连接未释放、RSS 增长超阈值 → 退出码 1。
 * 报告写入 docs/soak-<时间>.md 与 .json。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 临时库含生产全量用户数据：创建前收紧 umask，确保目录 0700、拷贝与 WAL 文件 0600，
// 即便进程被 SIGKILL（无法捕获）导致清理失败，也不会被同机其他用户读取。
process.umask(0o077);

const arg = (name, fallback = "") => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const i = hit.indexOf("=");
  return i === -1 ? "true" : hit.slice(i + 1);
};
const num = (name, d) => Number(arg(name, String(d)));

const SPAWN = arg("spawn", "") === "true";
const PORT = num("port", 3400);
const BASE = (arg("base") || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const DURATION = num("duration", 180);
const INTERVAL = num("interval", 5);
const SSE_COUNT = num("sse", 10);
const SSE_HOLD = num("sseHold", 2000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => Math.round(n * 10) / 10;

let child = null;
let tmpDir = null;
let cleaned = false;

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (child && !child.killed) child.kill("SIGKILL");
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不掩盖主流程错误 */
    }
    tmpDir = null;
  }
}

// 退出与信号钩子：正常退出、uncaught、SIGINT/SIGTERM/SIGHUP 都清理临时库；
// SIGKILL 不可捕获，由上面的 umask 077 + chmod 600 兜底防泄露。
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(128 + (os.constants.signals[sig] ?? 0));
  });
}
process.on("uncaughtException", (err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});

// /api/health 的明细字段（sseClients / memory / counts）只对持有 token 的调用方开放，
// 这里生成一个仅供本次 soak 使用的 token 并注入给子进程，否则采样全是 undefined。
const HEALTH_TOKEN = process.env.WORKER_TOKEN || process.env.ADMIN_SECRET || "soak-local-token";

async function startServer() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-soak-"));
  fs.chmodSync(tmpDir, 0o700);
  const db = path.join(tmpDir, "soak.db");
  const src = path.join(process.cwd(), "data", "zhxb.db");
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, db);
    fs.chmodSync(db, 0o600);
  }

  // 直接用 node 跑 next 的 bin：Windows 上 node_modules/.bin/next 是 sh 脚本
  const nextBin = path.join("node_modules", "next", "dist", "bin", "next");
  child = spawn(process.execPath, [nextBin, "start", "-p", String(PORT)], {
    env: {
      ...process.env,
      DB_PATH: db,
      DISABLE_SCHEDULER: "1",
      RATE_LIMIT_MULTIPLIER: "100",
      WORKER_TOKEN: HEALTH_TOKEN,
      NODE_ENV: "production",
    },
    stdio: "ignore",
  });

  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      /* 等待启动 */
    }
    await sleep(500);
  }
  throw new Error("服务未就绪");
}

async function health() {
  const res = await fetch(`${BASE}/api/health`, {
    headers: { "x-worker-token": HEALTH_TOKEN },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`health ${res.status}`);
  return res.json();
}

async function timed(url) {
  const t0 = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  await res.arrayBuffer();
  return { ms: performance.now() - t0, status: res.status };
}

async function sseCycle() {
  const controllers = [];
  let established = 0;

  for (let i = 0; i < SSE_COUNT; i++) {
    const c = new AbortController();
    try {
      const res = await fetch(`${BASE}/api/feed/stream`, {
        headers: { accept: "text/event-stream" },
        signal: c.signal,
      });
      if (res.ok && res.body) {
        established++;
        const reader = res.body.getReader();
        (async () => {
          try {
            for (;;) {
              const { done } = await reader.read();
              if (done) break;
            }
          } catch {
            /* closed */
          }
        })();
        controllers.push(c);
      }
    } catch {
      /* 连接失败 */
    }
  }

  await sleep(SSE_HOLD);
  controllers.forEach((c) => c.abort());
  await sleep(3000); // 等待服务端感知断开

  const after = await health();
  return { established, clientsAfterClose: after.sseClients };
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const startedAt = new Date();

try {
  if (SPAWN) await startServer();

  const first = await health();
  const baselineClients = first.sseClients;
  const samples = [];
  const homeMs = [];
  const feedMs = [];
  const cycles = [];
  let errors = 0;

  console.log(
    `[soak] ${BASE} duration=${DURATION}s interval=${INTERVAL}s sse=${SSE_COUNT}×${SSE_HOLD}ms`
  );

  const endAt = Date.now() + DURATION * 1000;
  let nextSse = Date.now();

  while (Date.now() < endAt) {
    try {
      const h = await health();
      samples.push({
        t: Math.round((Date.now() - (endAt - DURATION * 1000)) / 1000),
        rss: h.memory?.rssMb ?? 0,
        heap: h.memory?.heapUsedMb ?? 0,
        sseClients: h.sseClients,
        dbLatency: h.dbLatencyMs,
      });

      const home = await timed(`${BASE}/`);
      const feed = await timed(`${BASE}/api/feed?since=0`);
      homeMs.push(home.ms);
      feedMs.push(feed.ms);
      if (home.status >= 400 || feed.status >= 400) errors++;
    } catch {
      errors++;
    }

    if (Date.now() >= nextSse) {
      try {
        const cycle = await sseCycle();
        cycles.push(cycle);
        console.log(
          `[soak] SSE 建立 ${cycle.established}/${SSE_COUNT}，关闭后剩余 ${cycle.clientsAfterClose}`
        );
      } catch {
        errors++;
      }
      // INTERVAL 单位是秒，这里统一换成毫秒（之前多乘了 1000，导致 4 小时才跑第二轮）
      nextSse = Date.now() + Math.max(15, INTERVAL * 3) * 1000;
    }

    await sleep(INTERVAL * 1000);
  }

  const last = samples[samples.length - 1] ?? { rss: 0 };
  const rssStart = samples[0]?.rss ?? 0;
  const rssEnd = last.rss ?? 0;
  const rssMax = Math.max(...samples.map((s) => s.rss), 0);
  const growth = rssEnd - rssStart;
  const hours = DURATION / 3600;
  const slope = hours > 0 ? growth / hours : 0;
  const leak = Math.max(0, ...cycles.map((c) => c.clientsAfterClose - baselineClients));

  const rssFail = growth > 150;
  const leakFail = leak > 2;
  const pass = errors === 0 && !rssFail && !leakFail;

  const report = `# 稳定性压测（soak）${stamp}

- 目标：${BASE}
- 时长：${DURATION}s（每 ${INTERVAL}s 采样，SSE 每轮 ${SSE_COUNT} 连接 × ${SSE_HOLD}ms）
- 环境：${os.type()} ${os.release()} / ${os.cpus().length} 核 / Node ${process.version}
- 数据量：${first.counts?.posts ?? "?"} 条线报

## 结果

| 指标 | 数值 |
|---|---|
| 请求错误 | ${errors} |
| 首页 p50 / p95 | ${round(pct(homeMs, 50))}ms / ${round(pct(homeMs, 95))}ms |
| 接口 p50 / p95 | ${round(pct(feedMs, 50))}ms / ${round(pct(feedMs, 95))}ms |
| RSS 起始 / 结束 / 峰值 | ${rssStart}MB / ${rssEnd}MB / ${rssMax}MB |
| RSS 增长 | ${round(growth)}MB（折合 ${round(slope)}MB/小时） |
| SSE 轮次 | ${cycles.length} |
| SSE 关闭后残留（最大） | ${leak} |
| 结论 | ${pass ? "✅ 通过" : "❌ 未通过"} |

## 采样

| 秒 | RSS(MB) | heap(MB) | SSE | DB(ms) |
|---|---|---|---|---|
${samples.map((s) => `| ${s.t} | ${s.rss} | ${s.heap} | ${s.sseClients} | ${s.dbLatency} |`).join("\n")}

## 判定规则

- 请求错误必须为 0
- SSE 关闭 3s 后，服务端连接数不得比基线多 2 个以上（否则视为连接泄漏）
- 2 小时内 RSS 增长建议 < 150MB；短时测试噪声大，以斜率参考
`;

  const dir = path.join(process.cwd(), "docs");
  fs.mkdirSync(dir, { recursive: true });
  const md = path.join(dir, `soak-${stamp}.md`);
  fs.writeFileSync(md, report);
  fs.writeFileSync(
    path.join(dir, `soak-${stamp}.json`),
    JSON.stringify({ samples, cycles, errors, growth, leak, pass }, null, 2)
  );

  console.log(
    `\n[soak] 错误 ${errors} | RSS ${rssStart}→${rssEnd}MB（${round(growth)}MB） | SSE 残留 ${leak} | ${pass ? "通过" : "未通过"}`
  );
  console.log(`[soak] 报告：${path.relative(process.cwd(), md)}`);

  process.exitCode = pass ? 0 : 1;
} finally {
  cleanup();
  void startedAt;
}
