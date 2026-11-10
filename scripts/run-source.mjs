#!/usr/bin/env node
/**
 * 手动触发采集：等价于 curl POST /api/worker/run，但不用自己拼 token 和中文 JSON。
 *
 *   node scripts/run-source.mjs            # 所有活跃源
 *   node scripts/run-source.mjs 12         # 只跑指定源（id 见 npm run db:stats）
 *   node scripts/run-source.mjs 12 --port 3000 --token "$WORKER_TOKEN"
 *
 * 踩坑提示：PowerShell 里 `curl -d "{\"sourceId\":12}"` 的转义会被吃掉，body 变成非法 JSON，
 * 路由 catch 成 {} 后就变成「跑全部源」——所以宁可走这个脚本。
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const sourceArg = argv.find((a) => /^\d+$/.test(a));
const port = Number(flag("port", process.env.PORT || 3000));

// 服务端只认 WORKER_TOKEN，脚本也从同一份文件取同一个键，不用每次手动 export
const tokenFromFile = () => {
  for (const file of [".env.local", ".env"]) {
    try {
      const text = fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
      const hit = text.match(/^\s*WORKER_TOKEN\s*=\s*(.+?)\s*$/m);
      if (hit) return hit[1].replace(/^['"]|['"]$/g, "");
    } catch {
      /* 文件不存在就继续 */
    }
  }
  return "";
};

// 与服务端 workerToken() 的豁免门控保持一致：只有显式放行开发态才有固定值，
// 其余情况一律要求 WORKER_TOKEN（不再回退 ADMIN_SECRET）。
const token =
  flag("token") ||
  process.env.WORKER_TOKEN ||
  tokenFromFile() ||
  (process.env.NODE_ENV !== "production" && process.env.ALLOW_INSECURE_DEV === "1"
    ? "dev-local-only"
    : "");
if (!token) {
  console.error("缺少令牌：请设置 WORKER_TOKEN 环境变量，或传 --token <值>");
  process.exit(2);
}
const base = `http://127.0.0.1:${port}`;

const body = sourceArg ? { sourceId: Number(sourceArg) } : {};

let res;
try {
  // 走请求头而不是 ?token=：URL 会进访问日志/Referer，泄露即长期有效
  res = await fetch(`${base}/api/worker/run`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-worker-token": token },
    body: JSON.stringify(body),
  });
} catch (err) {
  console.error(`连不上 ${base}：${err.message}`);
  console.error("dev 没起的话先跑  npm run dev  或  npm run dev:restart");
  process.exit(2);
}

const text = await res.text();
let data;
try {
  data = JSON.parse(text);
} catch {
  console.error(`HTTP ${res.status}，返回不是 JSON：${text.slice(0, 300)}`);
  process.exit(1);
}

if (!res.ok) {
  console.error(`HTTP ${res.status}：${JSON.stringify(data)}`);
  process.exit(1);
}

const results = data.results || [];
if (data.demo) {
  console.log(`演示线报已生成：#${data.demo.id ?? "?"} ${data.demo.title ?? ""}`);
  process.exit(0);
}
if (!results.length) {
  console.log(`没有结果：${JSON.stringify(data)}`);
  process.exit(0);
}

const pad = (v, w) => String(v).padEnd(w);
console.log(`\n${pad("源", 24)}${pad("抓取", 6)}${pad("新增", 6)}${pad("跳过", 6)}备注`);
for (const r of results) {
  const note = r.error || (r.busy ? "已有任务在执行" : "");
  console.log(
    `${pad(r.sourceName, 24)}${pad(r.fetched, 6)}${pad(r.added, 6)}${pad(r.skipped, 6)}${note}`
  );
}
const failed = results.filter((r) => r.error);
console.log(
  `\n合计：新增 ${results.reduce((s, r) => s + (r.added || 0), 0)} 条，失败 ${failed.length} 个源`
);
if (failed.length) process.exit(1);
