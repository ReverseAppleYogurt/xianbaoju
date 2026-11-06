#!/usr/bin/env node
/**
 * 压测脚本（零依赖）
 *
 *   node scripts/loadtest.mjs --base=http://localhost:3001 --duration=15 \
 *     --concurrency=20 --apiConcurrency=50 --sse=50 --sseDuration=20
 *
 * 场景：首页 SSR、增量接口 JSON、SSE 长连接。
 * 输出：终端摘要 + docs/loadtest-<时间>.md + docs/loadtest-<时间>.json
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const i = hit.indexOf("=");
  return i === -1 ? "true" : hit.slice(i + 1);
};

const BASE = arg("base", "http://localhost:3000").replace(/\/$/, "");
const DURATION = Number(arg("duration", "15"));
const CONCURRENCY = Number(arg("concurrency", "20"));
const API_CONCURRENCY = Number(arg("apiConcurrency", "50"));
const SSE = Number(arg("sse", "50"));
const SSE_DURATION = Number(arg("sseDuration", "20"));

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bench(name, url, { duration, concurrency, label }) {
  const lat = [];
  let errors = 0;
  let requests = 0;
  const end = Date.now() + duration * 1000;

  const worker = async () => {
    while (Date.now() < end) {
      const t0 = performance.now();
      try {
        const res = await fetch(url, {
          headers: { "user-agent": "zhxb-loadtest/1.0", accept: label },
          signal: AbortSignal.timeout(20_000),
        });
        await res.arrayBuffer();
        requests++;
        if (!res.ok) errors++;
        lat.push(performance.now() - t0);
      } catch {
        errors++;
        requests++;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));

  return {
    name,
    concurrency,
    requests,
    rps: round(requests / duration, 1),
    p50: round(pct(lat, 50)),
    p90: round(pct(lat, 90)),
    p95: round(pct(lat, 95)),
    p99: round(pct(lat, 99)),
    max: round(Math.max(0, ...lat)),
    errors,
    errorRate: round((errors / Math.max(1, requests)) * 100, 2),
  };
}

async function sseBench(count, duration) {
  const conns = [];
  const connectLat = [];
  let events = 0;
  let bytes = 0;
  const dec = new TextDecoder();

  for (let i = 0; i < count; i++) {
    const controller = new AbortController();
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE}/api/feed/stream`, {
        headers: { accept: "text/event-stream", "user-agent": "zhxb-loadtest/1.0" },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      connectLat.push(performance.now() - t0);

      const reader = res.body.getReader();
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value?.length ?? 0;
            if (value) {
              const text = dec.decode(value, { stream: true });
              events += (text.match(/event:/g) ?? []).length;
            }
          }
        } catch {
          /* abort */
        }
      })();

      conns.push(controller);
    } catch {
      /* 连接失败计入未建立 */
    }
  }

  await sleep(duration * 1000);
  conns.forEach((c) => c.abort());

  return {
    attempted: count,
    established: conns.length,
    connectP50: round(pct(connectLat, 50)),
    connectP95: round(pct(connectLat, 95)),
    duration,
    events,
    bytes,
  };
}

async function health() {
  try {
    // 明细字段需要 token：未配置时只会拿到公开字段，报告里相应项会缺失
    const token = process.env.WORKER_TOKEN || process.env.ADMIN_SECRET || "";
    const res = await fetch(`${BASE}/api/health`, {
      headers: token ? { "x-worker-token": token } : {},
      signal: AbortSignal.timeout(8000),
    });
    return await res.json();
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

console.log(
  `压测目标 ${BASE}  duration=${DURATION}s concurrency=${CONCURRENCY}/${API_CONCURRENCY} sse=${SSE}`
);

// 预热
for (let i = 0; i < 3; i++) {
  await fetch(`${BASE}/`, { signal: AbortSignal.timeout(15000) })
    .then((r) => r.arrayBuffer())
    .catch(() => {});
}

const before = await health();

const results = [];
results.push(
  await bench("首页 SSR", `${BASE}/`, {
    duration: DURATION,
    concurrency: CONCURRENCY,
    label: "text/html",
  })
);
results.push(
  await bench("增量接口 JSON", `${BASE}/api/feed?since=0`, {
    duration: DURATION,
    concurrency: API_CONCURRENCY,
    label: "application/json",
  })
);

const sse = await sseBench(SSE, SSE_DURATION);
const after = await health();

const lines = results
  .map(
    (r) =>
      `| ${r.name} | ${r.concurrency} | ${r.requests} | ${r.rps} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.errorRate}% |`
  )
  .join("\n");

const report = `# 压测报告 ${stamp}

- 目标：${BASE}
- 场景时长：${DURATION}s（SSE ${SSE_DURATION}s）
- 运行环境：${os.type()} ${os.release()} / ${os.cpus().length} 核 / Node ${process.version}
- 数据量：已发布 ${before?.counts?.posts ?? "?"} 条，评论 ${before?.counts?.comments ?? "?"}，点击 ${before?.counts?.clicks ?? "?"}

## HTTP

| 场景 | 并发 | 请求数 | RPS | p50(ms) | p95(ms) | p99(ms) | max(ms) | 错误率 |
|---|---|---|---|---|---|---|---|---|
${lines}

## SSE

- 尝试连接：${sse.attempted}，成功建立：${sse.established}
- 建连延迟 p50：${sse.connectP50}ms，p95：${sse.connectP95}ms
- 保持 ${sse.duration}s，收到事件：${sse.events}，数据量：${(sse.bytes / 1024).toFixed(1)}KB

## 服务端

- 压测前：dbLatency ${before?.dbLatencyMs ?? "?"}ms，SSE 连接 ${before?.sseClients ?? "?"}，uptime ${before?.uptimeSec ?? "?"}s
- 压测后：dbLatency ${after?.dbLatencyMs ?? "?"}ms，SSE 连接 ${after?.sseClients ?? "?"}，uptime ${after?.uptimeSec ?? "?"}s

## 解读

- 首页走 SSR + 数据库查询，单实例下 RPS 主要受 Node 单线程与 sql.js 同步查询影响；
  p95 明显高于 p50 时，通常是同一进程内抓取任务与请求抢占 CPU。
- 增量接口是纯内存查询，RPS 应显著高于首页。
- SSE 建连延迟反映长连接握手成本；事件数取决于当时是否有新线报入库（无新增时为 0 属正常）。
- 单实例 sql.js 必须单进程部署；上多实例前先迁 PostgreSQL，否则内存库会互相覆盖。
`;

const dir = path.join(process.cwd(), "docs");
fs.mkdirSync(dir, { recursive: true });
const mdPath = path.join(dir, `loadtest-${stamp}.md`);
fs.writeFileSync(mdPath, report);
fs.writeFileSync(
  path.join(dir, `loadtest-${stamp}.json`),
  JSON.stringify({ base: BASE, results, sse, before, after }, null, 2)
);

console.log(`\n| 场景 | 并发 | 请求 | RPS | p50 | p95 | p99 | 错误率 |`);
console.log(`|---|---|---|---|---|---|---|---|`);
results.forEach((r) =>
  console.log(
    `| ${r.name} | ${r.concurrency} | ${r.requests} | ${r.rps} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.errorRate}% |`
  )
);
console.log(
  `\nSSE：${sse.established}/${sse.attempted} 连接，建连 p95 ${sse.connectP95}ms，事件 ${sse.events}，${(sse.bytes / 1024).toFixed(1)}KB`
);
console.log(`\n→ 报告：${path.relative(process.cwd(), mdPath)}`);
