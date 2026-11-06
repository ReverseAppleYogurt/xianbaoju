import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";

const PORT = Number(process.env.CONTRACT_PORT || 3301);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = process.env.WORKER_TOKEN || process.env.ADMIN_SECRET || "zhxb-dev-secret";

const spec = JSON.parse(fs.readFileSync(path.join(process.cwd(), "docs", "openapi.json"), "utf8"));
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema({ $id: "spec", ...spec });

let child: ChildProcess | null = null;
let tmpDir = "";

function validate(name: string, data: unknown) {
  const fn = ajv.getSchema(`spec#/components/schemas/${name}`);
  assert.ok(fn, `OpenAPI 里没有 ${name}`);
  const ok = fn!(data);
  assert.ok(ok, `${name} 校验失败：${JSON.stringify(fn!.errors)}`);
}

async function get(pathname: string, init?: RequestInit) {
  return fetch(`${BASE}${pathname}`, {
    ...init,
    signal: AbortSignal.timeout(15000),
    redirect: init?.redirect ?? "manual",
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-contract-"));
  const db = path.join(tmpDir, "contract.db");
  const src = path.join(process.cwd(), "data", "zhxb.db");
  if (fs.existsSync(src)) fs.copyFileSync(src, db);

  // 直接用 node 跑 next 的 bin：Windows 上 node_modules/.bin/next 是 sh 脚本
  const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  child = spawn(process.execPath, [nextBin, "start", "-p", String(PORT)], {
    env: {
      ...process.env,
      DB_PATH: db,
      DISABLE_SCHEDULER: "1",
      RATE_LIMIT_MULTIPLIER: "50",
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
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("契约测试服务未就绪");
});

after(() => {
  child?.kill("SIGKILL");
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("GET /api/health 未鉴权只返回公开字段（HealthPublic）", async () => {
  const res = await get("/api/health");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("HealthPublic", data);
  assert.equal(data.ok, true);
  // 明细字段（counts / memory / sseClients）不得在未鉴权时泄露
  assert.equal(data.counts, undefined);
  assert.equal(data.memory, undefined);
  assert.equal(data.sseClients, undefined);
});

const HAS_TOKEN = Boolean(process.env.WORKER_TOKEN || process.env.ADMIN_SECRET);

test(
  "GET /api/health 带 token 返回明细（Health）",
  { skip: HAS_TOKEN ? false : "未配置 WORKER_TOKEN / ADMIN_SECRET，跳过明细校验" },
  async () => {
    const res = await get("/api/health", { headers: { "x-worker-token": TOKEN } });
    assert.equal(res.status, 200);
    validate("Health", await res.json());
  }
);

test("GET /api/feed 符合 FeedResponse schema", async () => {
  const res = await get("/api/feed?since=0");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("FeedResponse", data);
  assert.ok(data.items.length > 0, "种子数据应至少有一条线报");
});

test("GET /api/feed?since=abc 不报错且仍返回列表", async () => {
  const res = await get("/api/feed?since=abc");
  assert.equal(res.status, 200);
  validate("FeedResponse", await res.json());
});

test("GET /api/rank?window=3h 符合 RankResponse schema", async () => {
  const res = await get("/api/rank?window=3h");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("RankResponse", data);
  assert.equal(data.window, "3h");
});

test("GET /api/rank?window=xx 回退到 1h", async () => {
  const res = await get("/api/rank?window=xx");
  const data = await res.json();
  validate("RankResponse", data);
  assert.equal(data.window, "1h");
});

test("GET /api/suggest 符合 SuggestResponse schema", async () => {
  const res = await get("/api/suggest?q=%E6%8A%BD%E7%BA%B8");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("SuggestResponse", data);
  assert.ok(Array.isArray(data.items));
  for (const item of data.items) {
    assert.ok(typeof item.text === "string" && item.text.length > 0);
    assert.ok(["query", "term", "name"].includes(item.kind));
  }
});

test("GET /api/suggest 空查询也不报错", async () => {
  const res = await get("/api/suggest");
  assert.equal(res.status, 200);
  validate("SuggestResponse", await res.json());
});

test("GET /api/read 未登录返回空 ids", async () => {
  const res = await get("/api/read");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("ReadResponse", data);
  assert.deepEqual(data.ids, []);
});

test("POST /api/read 未登录返回 ok:false", async () => {
  const res = await get("/api/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [1, 2] }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, false);
});

test("POST /api/import 无 token → 401 + Error schema", async () => {
  const res = await get("/api/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ title: "x" }] }),
  });
  assert.equal(res.status, 401);
  validate("Error", await res.json());
});

test("POST /api/worker/run 无 token → 401", async () => {
  const res = await get("/api/worker/run", { method: "POST" });
  assert.equal(res.status, 401);
});

test("GET /api/scheduler 无凭证 → 401；带 token → 符合 Scheduler schema", async () => {
  const denied = await get("/api/scheduler");
  assert.equal(denied.status, 401);
  validate("Error", await denied.json());

  const ok = await get("/api/scheduler", { headers: { "x-worker-token": TOKEN } });
  assert.equal(ok.status, 200);
  validate("Scheduler", await ok.json());
});

test("/go/{id} 未知 id 跳回首页", async () => {
  const res = await get("/go/999999");
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location")!).pathname, "/");
});

test("RSS / sitemap 内容类型正确", async () => {
  const rss = await get("/rss.xml");
  assert.equal(rss.status, 200);
  assert.match(rss.headers.get("content-type") || "", /rss\+xml/);

  const sitemap = await get("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get("content-type") || "", /xml/);
});
