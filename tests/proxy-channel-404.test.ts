/**
 * P2-1 / P2-3 回归：
 * - /c/:slug 不存在时走真 404 + noindex,nofollow，且口径与 getChannelBySlug 一致
 *   （只按 slug 查，不过滤 is_active，停用频道不能被误杀）；
 * - proxy 只读句柄异常可观测：节流告警 + 清句柄 + 短冷却，冷启动 fileMustExist 失败不刷屏；
 * - closeStore() 关闭并摘掉 proxy 句柄与同生命周期状态。
 *
 * proxy.ts 依赖 next/server，node:test 不能直接 import；沿用 soft-404.test.ts 的
 * 源码接线断言，配合临时库行为断言（不碰 data/zhxb.db、不联网）。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import Database from "better-sqlite3";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type ProxyGlobal = {
  __zhxbProxyDb?: { close(): void };
  __zhxbProxyDbCooldownUntil?: number;
  __zhxbProxyDbWarn?: unknown;
};
const globals = globalThis as ProxyGlobal;

const proxySource = fs.readFileSync(path.join(process.cwd(), "src", "proxy.ts"), "utf8");
const dbSource = fs.readFileSync(path.join(process.cwd(), "src", "lib", "db.ts"), "utf8");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-proxy-channel-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const savedDbPath = process.env.DB_PATH;
let db: DbModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
});

after(async () => {
  if (db) await db.closeStore();
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("/c/:slug 走真 404 + noindex,nofollow，且不过滤 is_active", () => {
  assert.ok(
    proxySource.includes("const channelMatched = /^\\/c\\/"),
    "必须独立解析 /c/:slug，不能复用详情页 matched 变量"
  );
  assert.match(proxySource, /CHANNEL_SLUG_RE\.test\(channelMatched\[1\]\)/);
  assert.match(proxySource, /channelExists\(channelMatched\[1\]\)/);
  assert.match(proxySource, /recordSecEvent\(req, pathname, "bad_channel_slug"\)/);
  assert.match(proxySource, /hardNotFoundNoIndex\(req, requestHeaders\)/);
  assert.match(proxySource, /X-Robots-Tag", "noindex, nofollow"/);
  const sqlLine = proxySource.split("\n").find((line) => line.includes("SELECT 1 FROM channels"));
  assert.ok(sqlLine, "缺少频道存在性 SQL");
  assert.match(sqlLine, /SELECT 1 FROM channels WHERE slug = \?/);
  assert.ok(!sqlLine.includes("is_active"), "频道判定不能按 is_active 过滤，否则停用频道被误杀");
});

test("频道匹配未破坏 /p/:id 既有闸门", () => {
  assert.ok(proxySource.includes("const matched = /^\\/p\\/"));
  assert.match(
    proxySource,
    /const postId = matched \? parsePostProxySegment\(matched\[1\]\) : null;/
  );
  assert.match(
    proxySource,
    /if \(matched && \(!POST_ID_RE\.test\(postId \?\? ""\) \|\| Number\(postId\) > postIdCeiling\(\)\)\)/
  );
  assert.match(proxySource, /if \(matched && !publishedPostExists\(Number\(postId\)\)\)/);
  assert.match(proxySource, /SELECT 1 FROM posts WHERE id = \? AND status = \?/);
});

test("行为：频道存在性 SQL 命中停用频道、不命中不存在的 slug", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE channels (slug TEXT PRIMARY KEY, is_active INTEGER NOT NULL)");
    db.prepare("INSERT INTO channels (slug, is_active) VALUES (?, ?)").run("deals", 1);
    db.prepare("INSERT INTO channels (slug, is_active) VALUES (?, ?)").run("paused", 0);
    const exists = (slug: string) =>
      Boolean(db.prepare("SELECT 1 FROM channels WHERE slug = ?").get(slug));
    assert.equal(exists("deals"), true);
    assert.equal(exists("paused"), true, "停用频道必须被代理层视为存在");
    assert.equal(exists("missing"), false);
  } finally {
    db.close();
  }
});

test("只读句柄异常：节流告警 + 清句柄 + 短冷却，且两种判定都 fail-open", () => {
  assert.match(proxySource, /__zhxbProxyDb/);
  assert.match(proxySource, /PROXY_DB_WARN_WINDOW_MS = 60_000/);
  assert.match(proxySource, /PROXY_DB_RETRY_COOLDOWN_MS = 5_000/);
  assert.match(proxySource, /event: "proxy_db_readonly_failed"/);
  assert.match(proxySource, /console\.warn\(\s*JSON\.stringify/);
  assert.match(proxySource, /now - state\.lastLog < PROXY_DB_WARN_WINDOW_MS\) return;/);
  assert.match(
    proxySource,
    /Date\.now\(\) < \(proxyDb\.__zhxbProxyDbCooldownUntil \?\? 0\)\) return null/
  );

  const failStart = proxySource.indexOf("function failProxyDb");
  const failEnd = proxySource.indexOf("\n}\n", failStart);
  const failBody = proxySource.slice(failStart, failEnd > 0 ? failEnd : undefined);
  assert.match(failBody, /delete proxyDb\.__zhxbProxyDb/);
  assert.match(
    failBody,
    /__zhxbProxyDbCooldownUntil = Date\.now\(\) \+ PROXY_DB_RETRY_COOLDOWN_MS/
  );
  assert.match(failBody, /warnProxyDbFailure\(reason, err\)/);
  assert.equal(
    (proxySource.match(/!result\.ok \|\| Boolean\(result\.row\)/g) ?? []).length,
    2,
    "帖子与频道判定都必须在读库异常时 fail-open"
  );
});

test("冷启动 fileMustExist 失败只按窗口告警，不每请求刷屏", () => {
  const start = proxySource.indexOf("function proxyDbHandle");
  const end = proxySource.indexOf("\n}\n", start);
  const body = proxySource.slice(start, end > 0 ? end : undefined);
  assert.match(body, /fileMustExist: true/);
  assert.match(body, /failProxyDb\("open", err\)/);
  assert.match(body, /return null/);
  const warnStart = proxySource.indexOf("function warnProxyDbFailure");
  const warnEnd = proxySource.indexOf("\n}\n", warnStart);
  const warnBody = proxySource.slice(warnStart, warnEnd > 0 ? warnEnd : undefined);
  assert.match(warnBody, /state\.count \+= 1/);
  assert.match(warnBody, /state\.lastLog = now/);
  assert.match(warnBody, /lastLog: 0/);
});

test("closeStore() 关闭并摘掉 proxy 句柄，冷却/告警状态一并清零", async () => {
  let closed = 0;
  globals.__zhxbProxyDb = {
    close: () => {
      closed += 1;
    },
  };
  globals.__zhxbProxyDbCooldownUntil = Date.now() + 5_000;
  globals.__zhxbProxyDbWarn = { windowStart: Date.now(), count: 3, lastLog: Date.now() };
  await db.closeStore();
  assert.equal(closed, 1);
  assert.equal(globals.__zhxbProxyDb, undefined);
  assert.equal(globals.__zhxbProxyDbCooldownUntil, undefined);
  assert.equal(globals.__zhxbProxyDbWarn, undefined);
  assert.match(dbSource, /delete globalProxyDb\.__zhxbProxyDb/);
  assert.doesNotMatch(dbSource, /from "\.\.\/proxy/, "db.ts 不能反向 import proxy.ts（循环依赖）");
});

test("closeStore() 遇到 proxy 句柄 close 抛错仍完成清理且不向外抛", async () => {
  const original = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    globals.__zhxbProxyDb = {
      close: () => {
        throw new Error("closed handle");
      },
    };
    await db.closeStore();
    assert.equal(globals.__zhxbProxyDb, undefined);
    assert.ok(
      logs.some((args) => String(args[0]).includes("proxy")),
      "关闭失败应留日志"
    );
  } finally {
    console.error = original;
  }
});

test("closeStore() 清零其余 globalThis 跨请求缓存键", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const cacheKeys = [
    "__zhxbPushRulesCache",
    "__zhxbSuggestDict",
    "__zhxbQuerySeen",
    "__zhxbRl",
    "__zhxbRlLruEvictions",
    "__zhxbRlLruWarnAt",
    "__zhxbLocks",
    "__zhxbCaptchaFail",
    "__zhxbSsePerIp",
    "__zhxbPvBehavior",
    "__zhxbPvHuman",
    "__zhxbClickBehavior",
  ] as const;
  for (const key of cacheKeys) {
    g[key] = key === "__zhxbRlLruEvictions" || key === "__zhxbRlLruWarnAt" ? 7 : new Map();
  }
  for (const key of cacheKeys) {
    assert.notEqual(g[key], undefined, `${key} 预置失败`);
  }
  await db.closeStore();
  for (const key of cacheKeys) {
    assert.equal(g[key], undefined, `${key} 应在 closeStore 后清空`);
  }
});
