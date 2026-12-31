/**
 * eng-perf-20261231-c2：开机索引补充 + dispatchPost 通道级并行的契约测试。
 *
 * ① POST_DEFAULTS_INDEX_SQL 新增 idx_posts_platform / idx_push_logs_channel_time，
 *    在内存库按真实启动顺序（SCHEMA_SQL → runMigrations → 补列 → 本段）执行两次不报错（幂等）。
 * ② dispatchPost 多通道并行语义等价：mock 3 个 bark 通道（1 成功 / 1 非致命 500 / 1 致命 404），
 *    断言记账结果与串行语义一致——致命错误停用通道（fail_count+100、enabled=0）、
 *    非致命只累 fail_count（enabled=1）、成功通道写 ok 日志并记录 push_channel_ms，
 *    且三个通道的出站请求真实并发（并发峰值 = 3）。
 *
 * 通道 mock 手法沿用 tests/comment-links.test.ts 的子进程 runner 模式：
 * node --experimental-strip-types --experimental-test-module-mocks 起 runner，
 * mock.module 直通 src/lib/ssrf.ts 的 assertPublicUrlDeep（不真发网络、不触发 DNS），
 * 再替换 globalThis.fetch 按 Bark KEY 返回 200/500/404。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";
import { runMigrations } from "../src/lib/migrations.ts";
import type { Database } from "sql.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/* ------------------------------- ① 幂等索引 ------------------------------- */

const PLATFORM_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_posts_platform ON posts\s*\(\s*platform\s*\)\s*WHERE status = 'published' AND platform <> ''/i;
const PUSH_LOGS_INDEX_DEF =
  /CREATE INDEX IF NOT EXISTS idx_push_logs_channel_time ON push_logs\s*\(\s*channel_id\s*,\s*status\s*,\s*created_at DESC\s*,\s*post_id\s*\)/i;

function indexNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA index_list(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function indexColumns(db: SqlJsCompat, index: string): string[] {
  const res = db.exec(`PRAGMA index_info(${index})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

/** 复刻 db.ts createStore 的真实启动顺序：SCHEMA_SQL → 迁移 → 补列 → POST_DEFAULTS_INDEX_SQL */
async function openBootstrappedMemoryDb(): Promise<SqlJsCompat> {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  await runMigrations(db as unknown as Database);
  // ensureDefaults 的等价补列（见 tests/perf-indexes.test.ts 同款说明）
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  // 幂等：开机必执行段重复执行不得报错（本段新增两条索引均为 CREATE INDEX IF NOT EXISTS）
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);
  db.raw.exec(POST_DEFAULTS_INDEX_SQL);
  return db;
}

test("POST_DEFAULTS_INDEX_SQL 含 idx_posts_platform / idx_push_logs_channel_time 幂等定义", () => {
  assert.match(POST_DEFAULTS_INDEX_SQL, PLATFORM_INDEX_DEF, "缺少 idx_posts_platform 定义");
  assert.match(
    POST_DEFAULTS_INDEX_SQL,
    PUSH_LOGS_INDEX_DEF,
    "缺少 idx_push_logs_channel_time 定义"
  );
});

test("内存库按启动顺序重复执行 POST_DEFAULTS_INDEX_SQL 不报错，两条新索引列序正确", async () => {
  const db = await openBootstrappedMemoryDb();

  assert.ok(
    indexNames(db, "posts").includes("idx_posts_platform"),
    "posts 缺少部分索引 idx_posts_platform"
  );
  assert.deepEqual(indexColumns(db, "idx_posts_platform"), ["platform"], "列序必须为 platform");

  assert.ok(
    indexNames(db, "push_logs").includes("idx_push_logs_channel_time"),
    "push_logs 缺少复合索引 idx_push_logs_channel_time"
  );
  assert.deepEqual(
    indexColumns(db, "idx_push_logs_channel_time"),
    ["channel_id", "status", "created_at", "post_id"],
    "索引列序必须为 channel_id, status, created_at, post_id"
  );

  // 部分索引的 WHERE 口径直接从 sqlite_master 读回，防止与查询条件漂移
  const ddl = db.exec(
    `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_posts_platform'`
  )[0].values[0][0] as string;
  assert.match(
    ddl,
    /WHERE status = 'published' AND platform <> ''/,
    "idx_posts_platform 必须保留部分索引 WHERE 条件"
  );
  db.close();
});

/* ------------------------ ② dispatchPost 通道级并行 ------------------------ */

type RunnerOutput = {
  result: { sent: number; failed: number };
  maxActive: number;
  fetchUrls: string[];
  logs: { channel_id: number; status: string; detail: string }[];
  channels: { id: number; enabled: number; fail_count: number }[];
};

/** 子进程 runner：mock.module 直通 SSRF 复查 + 替换 globalThis.fetch，跑真实 dispatchPost + 真实记账 */
function buildRunner(): string {
  return `
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const root = process.argv[2];
const outPath = process.argv[3];

// src/ 内部相对 import 不带扩展名，测试进程补一个 .ts 解析钩子（与 push-channels.test.ts 一致）
register(pathToFileURL(path.join(root, "tests/support/loader.mjs")).href);

// SSRF 复查直通：测试不真发网络，出站请求由下方 mock fetch 承接（不触发 DNS 解析）。
// mock.module 是整模块替换，必须补齐 ssrf.ts 的全部导出（jd-union/pdd-union 等也 import）
mock.module(pathToFileURL(path.join(root, "src/lib/ssrf.ts")).href, {
  namedExports: {
    allowPrivateSourcesForIngest: () => false,
    assertPublicUrl: () => {},
    assertPublicUrlDeep: async () => {},
  },
});

// 三个 bark 通道共用同一服务器 URL，按 config.key 区分行为；记录并发峰值证明真并行
let active = 0;
let maxActive = 0;
const fetchUrls = [];
globalThis.fetch = async (input) => {
  const url = String(input);
  fetchUrls.push(url);
  const key = decodeURIComponent(new URL(url).pathname.split("/")[1] ?? "");
  const status = { "key-ok": 200, "key-500": 500, "key-404": 404 }[key] ?? 500;
  active++;
  maxActive = Math.max(maxActive, active);
  // 让三个通道的请求窗口重叠：串行版（逐通道 await）下 maxActive 只会是 1
  await new Promise((resolve) => setTimeout(resolve, 150));
  active--;
  return new Response("", { status });
};

const dbmod = await import(pathToFileURL(path.join(root, "src/lib/db.ts")).href);
const push = await import(pathToFileURL(path.join(root, "src/lib/push.ts")).href);

const stamp = "2026-12-31 00:00:00";
for (const key of ["key-ok", "key-500", "key-404"]) {
  await dbmod.run(
    \`INSERT INTO push_channels (user_id, name, type, config, enabled, fail_count, created_at)
     VALUES (0, ?, 'bark', ?, 1, 0, ?)\`,
    [key, JSON.stringify({ key }), stamp]
  );
}

const post = {
  id: 4242,
  channel_id: 1,
  title: "维达抽纸好价",
  content: "",
  image: "",
  source_name: "",
  source_url: "",
  author: "",
  platform: "京东",
  price: 20,
  coupon: "",
  status: "published",
  is_pinned: 0,
  is_ad: 0,
  hot: 0,
  pv: 0,
  published_at: stamp,
  created_at: stamp,
  channel_name: "呀呀",
  channel_prefix: "优惠券",
  channel_color: "",
  channel_slug: "yaya",
  comment_count: 0,
  clicks: 0,
};

const result = await push.dispatchPost(post);

const logs = await dbmod.all(
  \`SELECT channel_id, status, detail FROM push_logs ORDER BY id ASC\`
);
const channels = await dbmod.all(
  \`SELECT id, enabled, fail_count FROM push_channels ORDER BY id ASC\`
);

fs.writeFileSync(outPath, JSON.stringify({ result, maxActive, fetchUrls, logs, channels }));
await dbmod.closeStore();
process.exit(0);
`;
}

test("dispatchPost 三通道并行记账与串行语义一致：1 送达 / 1 非致命累 fail_count / 1 致命停用", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eng-perf-push-"));
  const runnerPath = path.join(dir, "runner.ts");
  const outPath = path.join(dir, "out.json");
  const dbPath = path.join(dir, "test.db");
  fs.writeFileSync(runnerPath, buildRunner(), "utf8");

  try {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--experimental-test-module-mocks", runnerPath, ROOT, outPath],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, DB_PATH: dbPath },
        timeout: 120_000,
      }
    );
    assert.equal(
      run.status,
      0,
      `runner 退出码 ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`
    );

    const out = JSON.parse(fs.readFileSync(outPath, "utf8")) as RunnerOutput;

    // 并行证据：三个通道的出站请求同时在场（串行版逐通道 await 只会到 1）
    assert.equal(out.maxActive, 3, `出站请求并发峰值应为 3，实测 ${out.maxActive}`);
    assert.equal(out.fetchUrls.length, 3, "三个通道都应发出一次请求");

    // 返回值与串行语义一致：1 成功 + 1 非致命失败 + 1 致命失败
    assert.deepEqual(out.result, { sent: 1, failed: 2 });

    // 记账：致命 404 停用通道（fail_count+100、enabled=0），非致命 500 只累 fail_count
    const byId = new Map(out.channels.map((c) => [c.id, c]));
    assert.equal(byId.get(1)?.fail_count, 0, "成功通道不得累 fail_count");
    assert.equal(byId.get(1)?.enabled, 1, "成功通道必须保持启用");
    assert.equal(byId.get(2)?.fail_count, 1, "非致命 500 只累 1 次 fail_count");
    assert.equal(byId.get(2)?.enabled, 1, "非致命 500 不得停用通道");
    assert.equal(byId.get(3)?.fail_count, 100, "致命 404 的 bumpPushFail(fatal) 加 100");
    assert.equal(byId.get(3)?.enabled, 0, "致命 404 必须自动停用通道");

    // 日志：三条各一条，ok 通道 detail 是含 push_channel_ms 的 JSON；失败通道同理
    assert.equal(out.logs.length, 3, `应有 3 条推送日志，实测 ${out.logs.length}`);
    const logByChannel = new Map(out.logs.map((l) => [l.channel_id, l]));

    const okLog = logByChannel.get(1);
    assert.ok(okLog, "成功通道缺日志");
    assert.equal(okLog?.status, "ok");
    const okDetail = JSON.parse(okLog?.detail ?? "{}") as {
      title?: string;
      push_channel_ms?: number;
    };
    assert.match(okDetail.title ?? "", /维达抽纸好价/, "ok 日志必须保留推送标题");
    assert.equal(typeof okDetail.push_channel_ms, "number", "ok 日志必须记录 push_channel_ms");
    assert.ok((okDetail.push_channel_ms ?? -1) >= 0);

    const softLog = logByChannel.get(2);
    assert.ok(softLog, "非致命通道缺日志");
    assert.equal(softLog?.status, "error");
    const softDetail = JSON.parse(softLog?.detail ?? "{}") as {
      message?: string;
      push_channel_ms?: number;
    };
    assert.equal(softDetail.message, "Bark HTTP 500", "非致命错误信息必须写入日志");
    assert.equal(typeof softDetail.push_channel_ms, "number");

    const fatalLog = logByChannel.get(3);
    assert.ok(fatalLog, "致命通道缺日志");
    assert.equal(fatalLog?.status, "error");
    const fatalDetail = JSON.parse(fatalLog?.detail ?? "{}") as {
      message?: string;
      push_channel_ms?: number;
    };
    assert.equal(fatalDetail.message, "Bark HTTP 404", "致命错误信息必须写入日志");
    assert.equal(typeof fatalDetail.push_channel_ms, "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
