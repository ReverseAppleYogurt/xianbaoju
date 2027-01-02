import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import Database from "better-sqlite3";

const PORT = Number(process.env.CONTRACT_PORT || 3301);
const BASE = `http://127.0.0.1:${PORT}`;
// 测试进程与它 spawn 的服务必须用同一枚令牌：生产模式没有 dev-local-only 兜底，
// 缺 WORKER_TOKEN 时 /api/scheduler 恒 401（干净 CI 上的既有 P0）。
const CONTRACT_TOKEN = process.env.WORKER_TOKEN || randomBytes(24).toString("hex");
const TOKEN = CONTRACT_TOKEN;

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
  // 保留子进程 stderr：next start 无生产构建时会秒退并输出
  // "Could not find a production build in the '.next' directory"，旧版 stdio:ignore
  // 把这条真实原因吞掉，只剩 30s 后的「服务未就绪」，无法区分构建缺失与端口冲突。
  let stderrTail = "";
  child = spawn(process.execPath, [nextBin, "start", "-p", String(PORT)], {
    env: {
      ...process.env,
      DB_PATH: db,
      // 契约测试自带种子数据与令牌，不依赖宿主 DB / .env.local / CI secrets
      SEED_DEMO: "1",
      WORKER_TOKEN: CONTRACT_TOKEN,
      RATE_LIMIT_MULTIPLIER: "50",
      NODE_ENV: "production",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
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
  throw new Error(
    `契约测试服务未就绪（stderr: ${stderrTail || "无输出；检查 .next 生产构建是否存在"}）`
  );
});

after(async () => {
  child?.kill("SIGKILL");
  // Windows 上 next start 退出稍慢；DB 仍被占用时 rmSync 会 EBUSY，先等再清
  await new Promise((resolve) => setTimeout(resolve, 800));
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言结果 */
    }
  }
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

// 服务恒注入 WORKER_TOKEN: CONTRACT_TOKEN，明细用例不该再因宿主缺变量被 skip
const HAS_TOKEN = Boolean(CONTRACT_TOKEN);

test(
  "GET /api/health 带 token 返回明细（Health）",
  { skip: HAS_TOKEN ? false : "缺少契约令牌，跳过明细校验" },
  async () => {
    const res = await get("/api/health", { headers: { "x-worker-token": TOKEN } });
    assert.equal(res.status, 200);
    validate("Health", await res.json());
  }
);

test("GET /api/captcha/math 出算术题但不回显答案（U2 C4）", async () => {
  const res = await get("/api/captcha/math", { headers: { "x-forwarded-proto": "http" } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^image\/svg\+xml/);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const body = await res.text();
  assert.match(body, /\d{2} [+-] \d{2} = \?/);
  assert.match(body, /aria-label="算术验证码"/);
  assert.doesNotMatch(body, /answer|data-answer|<script|javascript:/i);
  const cookie = res.headers.get("set-cookie") ?? "";
  assert.match(cookie, /zh_cap=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Max-Age=180/i);
  assert.doesNotMatch(cookie, /Secure/i);
});

test("GET /api/captcha/math 在 https 前向头下下发 Secure Cookie", async () => {
  const res = await get("/api/captcha/math", { headers: { "x-forwarded-proto": "https" } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie") ?? "", /Secure/i);
});

test("GET /api/captcha/math 缺 XFP 时按契约服务器的 NODE_ENV 回退，不带 Secure", async () => {
  const res = await get("/api/captcha/math");
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.headers.get("set-cookie") ?? "", /Secure/i);
});

test("GET /facts.json 返回机器可读事实索引", async () => {
  const res = await get("/facts.json");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
  const body = (await res.json()) as {
    schema_version: string;
    count: number;
    items: Array<{ id: number; links: { canonical: string; markdown: string; facts: string } }>;
  };
  assert.equal(body.schema_version, "1.0");
  assert.ok(Array.isArray(body.items));
  assert.ok(body.items.length > 0, "facts 索引应至少包含一条，空索引会让链接格式断言静默跳过");
  for (const item of body.items) {
    assert.match(item.links.canonical, /\/p\/\d+$/);
    assert.match(item.links.markdown, /\.md$/);
    assert.match(item.links.facts, /\.facts\.json$/);
  }
});

test("单帖 Markdown / facts.json 可用且超上限 id 为 404", async () => {
  const feed = await get("/api/feed?since=0");
  const feedBody = (await feed.json()) as { items?: Array<{ id: number }> };
  const id = feedBody.items?.[0]?.id;
  assert.ok(id && Number.isInteger(id), "feed 应返回真实帖子 id");

  const md = await get(`/p/${id}.md`);
  assert.equal(md.status, 200);
  assert.match(md.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.match(md.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.match(md.headers.get("link") ?? "", /rel="canonical"/);
  assert.match(await md.text(), /^# /);

  const facts = await get(`/p/${id}.facts.json`);
  assert.equal(facts.status, 200);
  assert.match(facts.headers.get("content-type") ?? "", /application\/json/);
  const factsBody = (await facts.json()) as { id: number; links: { canonical: string } };
  assert.equal(factsBody.id, id);
  assert.match(factsBody.links.canonical, new RegExp(`/p/${id}$`));

  assert.equal((await get("/p/999999999.md")).status, 404);
  assert.equal((await get("/p/999999999.facts.json")).status, 404);
});

test("GET /api/feed 符合 FeedResponse schema", async () => {
  const res = await get("/api/feed?since=0");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("FeedResponse", data);
  assert.ok(data.items.length > 0, "种子数据应至少有一条线报");
});

// 公开 JSON 契约白名单（隐私扫描 P1）：FEED_SELECT 是 SELECT p.*，
// route 若 ...p 展开整行会把运营/内部列原样吐出去。invalid_reason 在白名单内，不算泄露。
test("GET /api/feed 公开 JSON 只含白名单字段，不泄露 posts 内部列", async () => {
  const res = await get("/api/feed?since=0");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("FeedResponse", data);
  assert.ok(data.items.length > 0, "种子数据应至少有一条线报");
  const item = data.items[0] as Record<string, unknown>;
  const internalKeys = [
    "source_url",
    "source_name",
    "author",
    "coupon",
    "status",
    "is_ad",
    "pv",
    "clicks",
    "clicks_clean",
    "created_at",
    "fingerprint",
    "channel_id",
  ];
  for (const key of internalKeys) {
    assert.equal(item[key], undefined, `公开 feed 泄露内部字段 ${key}`);
  }
  for (const key of ["id", "title", "content", "published_at", "channel_slug", "comment_count"]) {
    assert.ok(key in item, `公开 feed 缺契约字段 ${key}`);
  }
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

test("GET /api/rank 缺省 window 默认 1h 且符合 RankResponse schema", async () => {
  const res = await get("/api/rank");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  const data = await res.json();
  validate("RankResponse", data);
  assert.equal(data.window, "1h");
});

test("GET /api/rank?window=6h 符合 RankResponse schema", async () => {
  const res = await get("/api/rank?window=6h");
  assert.equal(res.status, 200);
  const data = await res.json();
  validate("RankResponse", data);
  assert.equal(data.window, "6h");
});

test("GET /api/rank 非法 window 返回 400 明确错误（不回退 1h）", async () => {
  // 白名单 1h/3h/6h；参数存在但非法（xx / 24h / 空串）一律 400，响应不得含 items
  for (const bad of ["xx", "24h", ""]) {
    const res = await get(`/api/rank?window=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, `window=${JSON.stringify(bad)} 应返回 400`);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    const data = (await res.json()) as {
      error?: unknown;
      allowed?: unknown;
      items?: unknown;
      window?: unknown;
    };
    assert.equal(data.error, "invalid window");
    assert.deepEqual(data.allowed, ["1h", "3h", "6h"]);
    assert.equal(data.items, undefined, "400 响应不得含 items");
    assert.equal(data.window, undefined, "400 响应不得回退 window");
  }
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
  // 站内 302 用相对 Location（反代下 req.url 可能是 0.0.0.0:3000）
  assert.equal(res.headers.get("location"), "/");
});

test("/jump 正文短链中转：白名单 URL 302 到原地址、带 noindex", async () => {
  const res = await get("/jump?u=" + encodeURIComponent("https://u.jd.com/abc12345"));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://u.jd.com/abc12345");
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
});

test("/jump 非白名单域名 403、空 u 跳首页", async () => {
  const bad = await get("/jump?u=" + encodeURIComponent("https://evil.example.com/x"));
  assert.equal(bad.status, 403);
  const empty = await get("/jump");
  assert.equal(empty.status, 302);
  assert.equal(empty.headers.get("location"), "/");
});

test("/jump 带合法 p 归因位透传到 X-Jump-Post，非法 p 被忽略", async () => {
  // 显式种一条「我方已转链」记录，才能覆盖「有推广链 → 跳我方推广目标且透传 X-Jump-Post」。
  // （2026-12-14 起无推广行的上游链也放行原链；合法 postId 仍会透传 X-Jump-Post，
  //  只是无 promo 胜出、不记点击，见下一用例。）
  // 本地 data/zhxb.db 恰好有行会假绿，这里先删再插以保证两种环境前缀一致。
  const db = new Database(path.join(tmpDir, "contract.db"));
  try {
    db.prepare("DELETE FROM post_links WHERE post_id = ? AND raw_url = ?").run(
      12345,
      "https://u.jd.com/abc12345"
    );
    db.prepare(
      "INSERT INTO post_links (post_id, raw_url, target_url, label, provider) VALUES (?, ?, ?, ?, ?)"
    ).run(
      12345,
      "https://u.jd.com/abc12345",
      "https://union-click.jd.com/mocked",
      "京东直达链接",
      "jd"
    );
  } finally {
    db.close();
  }
  const ok = await get("/jump?u=" + encodeURIComponent("https://u.jd.com/abc12345") + "&p=12345");
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("x-jump-post"), "12345");
  const bad = await get("/jump?u=" + encodeURIComponent("https://u.jd.com/abc12345") + "&p=abc");
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.get("x-jump-post"), null);
});

test("/jump 合法 p + 上游联盟链且库内无我方推广链 → 放行原链、仍透传 X-Jump-Post（2026-12-14 口径）", async () => {
  const postId = 987654321;
  const upstream = "https://u.jd.com/9zzzzzzz";
  // 防本地 data/zhxb.db 里恰好有该帖脏行造成假绿；CI 干净库上这是空操作。
  const db = new Database(path.join(tmpDir, "contract.db"));
  try {
    db.prepare("DELETE FROM post_links WHERE post_id = ?").run(postId);
  } finally {
    db.close();
  }

  const res = await get(`/jump?u=${encodeURIComponent(upstream)}&p=${postId}`);
  assert.equal(res.status, 302);
  // 2026-12-14 起不再拦回详情页：无我方推广行时保持上游原链放行（仍过白名单；佣金归上游）。
  assert.equal(res.headers.get("location"), upstream);
  // 合法 postId 照常透传 X-Jump-Post（route.ts 对任意合法 postId 都设置该头）；
  // 但无我方推广链胜出，不记点击。
  assert.equal(res.headers.get("x-jump-post"), String(postId));
});

test("RSS / sitemap 内容类型正确", async () => {
  const rss = await get("/rss.xml");
  assert.equal(rss.status, 200);
  assert.match(rss.headers.get("content-type") || "", /rss\+xml/);

  const sitemap = await get("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get("content-type") || "", /xml/);
});

/* ---------------- SEO/GEO 机器可读端点契约（只新增断言，不改动既有断言） ---------------- */

test("robots.txt：文本类型 + sitemap 声明 + AI UA/联盟屏蔽", async () => {
  const res = await get("/robots.txt");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/plain/);
  const body = await res.text();
  assert.match(body, /^User-Agent:/im);
  assert.match(body, /Sitemap:/i);
  assert.ok(body.includes("GPTBot"), "放行引用型 AI 爬虫");
  assert.ok(body.includes("Disallow: /go/"), "联盟跳转保持屏蔽");
  assert.ok(!body.includes("Host:"), "不输出 Google 不支持的 Host 指令");
});

test("sitemap 索引与分片：XML 类型、合法结构、无诱导重抓的 lastmod", async () => {
  const index = await get("/sitemap-index.xml");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") || "", /xml/);
  const indexBody = await index.text();
  assert.match(indexBody, /<sitemapindex/);
  assert.ok(indexBody.includes("/sitemap.xml"));
  assert.ok(!indexBody.includes("<lastmod>"));

  const shard = await get("/sitemap/posts/1");
  assert.equal(shard.status, 200);
  assert.match(shard.headers.get("content-type") || "", /xml/);
  assert.match(await shard.text(), /<urlset/);
});

test("llms.txt / llms-full.txt：文本类型与可引用事实、引用规范", async () => {
  const llms = await get("/llms.txt");
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get("content-type") || "", /text\/plain/);
  const llmsBody = await llms.text();
  assert.ok(llmsBody.includes("# 线报局"));
  assert.ok(llmsBody.includes("## 最近线报"));
  assert.ok(llmsBody.includes("## 引用规范"));
  assert.ok(llmsBody.includes("/llms-full.txt"));

  const full = await get("/llms-full.txt");
  assert.equal(full.status, 200);
  assert.match(full.headers.get("content-type") || "", /text\/plain/);
  assert.ok((await full.text()).includes("完整线报清单"));
});

test("主 sitemap 覆盖订阅页；超上限帖子 id 为真 404", async () => {
  const sitemap = await get("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  const body = await sitemap.text();
  assert.match(body, /<urlset/);
  assert.ok(body.includes("/subscribe"), "订阅页应可被搜索引擎发现");

  const missing = await get("/p/999999999");
  assert.equal(missing.status, 404);
});

/* ---------------- 安全响应头 / XSS 回归（新增断言，不改动既有断言） ---------------- */

test("生产响应带 nonce 型 CSP，且每次请求 nonce 都不同", async () => {
  const [first, second] = await Promise.all([get("/"), get("/")]);
  const policy = first.headers.get("content-security-policy") ?? "";
  const scriptSrc =
    policy
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src ")) ?? "";

  assert.match(scriptSrc, /'nonce-[A-Za-z0-9+/_-]+'/);
  assert.match(scriptSrc, /'strict-dynamic'/);
  assert.ok(!scriptSrc.includes("unsafe-inline"));
  assert.ok(!scriptSrc.includes("unsafe-eval"));
  assert.match(policy, /report-uri \/api\/csp-report/);
  assert.match(policy, /img-src 'self' data:(?![^;]*https:)/);
  assert.equal(first.headers.get("x-csp-disabled"), null);
  assert.match(first.headers.get("reporting-endpoints") ?? "", /csp-endpoint/);
  // 基础安全响应头基线
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  assert.match(first.headers.get("strict-transport-security") ?? "", /max-age=\d+/);
  assert.match(first.headers.get("referrer-policy") ?? "", /strict-origin-when-cross-origin/);
  assert.match(first.headers.get("permissions-policy") ?? "", /camera=\(\)/);
  assert.equal(first.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(first.headers.get("x-permitted-cross-domain-policies"), "none");
  // 高熵 UA-CH 申请：HTTPS 下浏览器记住后带 sec-ch-ua-model / platform-version（补设备明细）
  assert.match(
    first.headers.get("accept-ch") ?? "",
    /Sec-CH-UA-Model,\s*Sec-CH-UA-Platform-Version/
  );
  assert.notEqual(policy, second.headers.get("content-security-policy"));
});

test("页面每个 script 都带与响应头一致的 nonce（含 404 分支）", async () => {
  for (const path of ["/", "/p/abc", "/search?q=x"]) {
    const res = await get(path);
    const nonce = /'nonce-([A-Za-z0-9+/_-]+)'/.exec(
      res.headers.get("content-security-policy") ?? ""
    )?.[1];
    assert.ok(nonce, `${path} 应下发带 nonce 的 CSP`);
    const html = await res.text();
    assert.ok(/<html|<!DOCTYPE/i.test(html), `${path} 应返回 HTML`);
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    assert.ok(scripts.length > 0, `${path} 应有框架脚本`);
    // strict-dynamic 下缺任何一个 nonce 都会让脚本被拦；这里逐个查，不只看带 nonce 的正例
    for (const tag of scripts) {
      assert.match(tag, new RegExp(`nonce="${nonce}"`), `缺 nonce：${tag.slice(0, 160)}`);
    }
  }
});

test("搜索关键词不会被反射成可执行标签", async () => {
  const q = encodeURIComponent("<img src=x onerror=alert(1)><script>alert(1)</script>");
  const res = await get(`/search?q=${q}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(/<html|<!DOCTYPE/i.test(html), "搜索页应返回 HTML，而不是空白/错误响应");
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("搜索"), "payload 应被当作页面文本处理");
});

test("CSP 上报端点接受报告且不回显报告体", async () => {
  const res = await get("/api/csp-report", {
    method: "POST",
    headers: { "content-type": "application/csp-report" },
    body: JSON.stringify({ "csp-report": { "violated-directive": "script-src" } }),
  });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
});

test("生产响应无 fail-open 标记，且 RSS / sitemap 不含 XML 非法控制字符", async () => {
  const home = await get("/");
  assert.equal(home.headers.get("x-csp-disabled"), null);
  for (const pathname of ["/rss.xml", "/sitemap.xml"]) {
    const xml = await (await get(pathname)).text();
    assert.ok(xml.startsWith("<?xml"), `${pathname} 应是 XML 文档`);
    assert.ok(
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml),
      `${pathname} 含 XML 1.0 非法控制字符`
    );
  }
});

test("写入接口拒绝非 JSON 请求，代理拒绝超大请求体", async () => {
  const read = await get("/api/read", { method: "POST", body: "{}" });
  assert.equal(read.status, 415);
  const push = await get("/api/push/subscribe", { method: "POST", body: "{}" });
  assert.equal(push.status, 415);
  const big = await get("/api/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(2 * 1024 * 1024 + 16),
  });
  assert.equal(big.status, 413);
});

test("安全配置探针需要 worker 令牌，且只返回布尔/计数", async () => {
  const denied = await get("/api/security-status");
  assert.equal(denied.status, 401);
  validate("Error", await denied.json());
  const res = await get("/api/security-status", { headers: { "x-worker-token": TOKEN } });
  assert.equal(res.status, 200);
  const data = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["csp", "issueCount", "secretsReady", "trustProxy"]);
  for (const value of Object.values(data)) {
    assert.equal(["boolean", "number"].includes(typeof value), true);
  }
});

test("图片代理拒绝无签名与危险协议，且不会返回 200", async () => {
  // 图片代理用进程内临时密钥兜底，未签名/危险协议一律 403；
  // 断言只要求「不得返回 200」，不把拒绝码与部署配置绑定。
  for (const pathname of [
    "/api/img",
    "/api/img?u=javascript%3Aalert(1)&s=x",
    "/api/img?u=https%3A%2F%2F127.0.0.1%2Fa.png&s=x",
  ]) {
    const res = await get(pathname);
    assert.ok(res.status >= 400, `${pathname} 应被拒绝，实际 ${res.status}`);
  }
});

/* ---------------- 主题 / 上班模式（2026-11-13 批复后补契约） ---------------- */

test("GET /api/theme 303 回站内且只写回默认主题", async () => {
  assert.ok(spec.paths["/api/theme"], "OpenAPI 必须登记 /api/theme");
  const res = await get("/api/theme?next=%2F");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/");
  assert.match(res.headers.get("set-cookie") ?? "", /theme=light-theme/);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
});

test("GET /api/theme 拒绝协议相对 next，不回显外部地址", async () => {
  const res = await get("/api/theme?next=%2F%2Fevil.example");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/");
});

/* ---------------- RSS / feed 外发去链回归（只新增断言，不改动既有断言） ---------------- */

function decodeXmlOnce(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function rssItemBlocks(
  xml: string
): Array<{ id: number; description: string; contentHtml: string }> {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, block]) => ({
    id: Number(/<link>[^<]*\/p\/(\d+)<\/link>/.exec(block)?.[1]),
    description: decodeXmlOnce(/<description>([\s\S]*?)<\/description>/.exec(block)?.[1] ?? ""),
    contentHtml: decodeXmlOnce(
      /<content:encoded>([\s\S]*?)<\/content:encoded>/.exec(block)?.[1] ?? ""
    ),
  }));
}

test("GET /rss.xml 的 content:encoded 走 renderContent 且 /jump 绝对化，description 无外链明文", async () => {
  const res = await get("/rss.xml");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  const xml = await res.text();
  const root = decodeXmlOnce(/<channel>[\s\S]*?<link>([^<]*)<\/link>/.exec(xml)?.[1] ?? "").replace(
    /\/+$/,
    ""
  );
  assert.ok(root, "RSS channel link 应给出站点根地址");
  const items = rssItemBlocks(xml);
  assert.ok(items.length > 0, "RSS 应至少有一条线报");

  let jumpCount = 0;
  for (const item of items) {
    assert.ok(Number.isInteger(item.id) && item.id > 0, `RSS item 缺帖子 id：${item.id}`);
    assert.doesNotMatch(item.description, /https?:\/\//, `description 仍有明文外链：id=${item.id}`);
    assert.ok(
      item.contentHtml === "" || item.contentHtml.startsWith("<p>"),
      `content:encoded 应为 renderContent HTML：id=${item.id}`
    );
    // renderContent 的 href 属性值里的 & 会先经 HTML 转义，断言前还原一次
    const hrefs = [...item.contentHtml.matchAll(/href="([^"]*)"/g)].map((m) =>
      m[1].replace(/&amp;/g, "&")
    );
    for (const href of hrefs) {
      assert.ok(!href.startsWith("/jump?"), `content:encoded 仍有相对 /jump：${href}`);
      assert.doesNotMatch(
        href,
        /^https?:\/\/(?:u\.jd\.com|m\.tb\.cn|s\.click\.taobao\.com)\//i,
        `content:encoded 仍有上游联盟裸链：${href}`
      );
      if (href.includes("/jump?u=")) {
        jumpCount++;
        assert.ok(href.startsWith(`${root}/jump?u=`), `/jump 未绝对化：${href}`);
        assert.match(href, new RegExp(`&p=${item.id}(?:&|$)`), `/jump 缺帖子归因：${href}`);
      }
    }
  }

  if (jumpCount === 0) {
    // 种子正文没有可转链 URL：用确定性输入锁定 renderContent + absoluteJumpLinks 的组合行为，
    // 避免「没有 /jump」被误判为通过。
    const { absoluteJumpLinks, renderContent } = await import("../src/lib/html.ts");
    const sample = "https://u.jd.com/abc12345 https://m.tb.cn/h.demo";
    const rendered = renderContent(sample, 1);
    const absolute = absoluteJumpLinks(rendered, `${root}/`);
    assert.ok(rendered.includes('href="/jump?u='), "renderContent 应产生相对 /jump");
    assert.ok(!absolute.includes('href="/jump?'), "absoluteJumpLinks 应消掉相对 /jump");
    assert.ok(absolute.includes(`href="${root}/jump?u=`), "/jump 应补站点前缀");
    assert.ok(absolute.replace(/&amp;/g, "&").includes("&p=1"), "/jump 应保留帖子归因");
  }
});

test("GET /api/feed?since=0 的 content 无裸 URL 且仍符合 FeedResponse", async () => {
  const res = await get("/api/feed?since=0");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const data = await res.json();
  validate("FeedResponse", data);
  assert.ok(data.items.length > 0, "种子数据应至少有一条线报");
  for (const item of data.items) {
    assert.equal(typeof item.content, "string");
    assert.doesNotMatch(item.content, /https?:\/\//, `feed content 仍有裸 URL：id=${item.id}`);
  }
});

test("频道 RSS 的 item description 无裸 URL（种子含频道时）", async () => {
  const sitemap = await get("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  const slug = /\/c\/([^<]+)<\/loc>/.exec(await sitemap.text())?.[1];
  if (!slug) return; // 种子库没有频道时不制造假绿
  const res = await get(`/c/${slug}/rss.xml`);
  assert.equal(res.status, 200);
  const items = rssItemBlocks(await res.text());
  assert.ok(items.length > 0, "频道 RSS 应至少有一条线报");
  for (const item of items) {
    assert.doesNotMatch(
      item.description,
      /https?:\/\//,
      `频道 description 仍有裸 URL：id=${item.id}`
    );
  }
});
