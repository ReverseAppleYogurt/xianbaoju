/**
 * prune-noimage-posts 的豁免回归：manual/draft/pinned 无图帖不能被选中。
 * 直接复用被测脚本导出的 PRUNE_WHERE，临时库不碰生产数据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = process.cwd();
const scriptPath = path.join(root, "scripts", "prune-noimage-posts.mjs");

test("无图帖清理：仅普通无图帖命中，manual/draft/pinned 均豁免", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-prune-noimg-exempt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));

  const dbPath = path.join(dir, "test.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      image TEXT,
      status TEXT NOT NULL DEFAULT 'published',
      is_pinned INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT
    );
    CREATE TABLE post_images (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      sort INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE post_links (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE TABLE link_clicks (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE TABLE favorites (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE TABLE read_marks (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE TABLE push_logs (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL);
    CREATE VIRTUAL TABLE posts_fts USING fts5(title, body);
  `);
  const insert = db.prepare(
    "INSERT INTO posts (id, image, status, is_pinned, fingerprint) VALUES (?, ?, ?, ?, ?)"
  );
  insert.run(1, null, "published", 0, "normal-noimg-1");
  insert.run(2, "", "published", 0, "manual-jdact-20261210-supermarket");
  insert.run(3, null, "draft", 0, "draft-noimg-3");
  insert.run(4, null, "published", 1, "pinned-noimg-4");
  db.close();

  // 直接引用被测脚本导出的片段；临时收窄 argv/DB_PATH，保证脚本只跑 DRY-RUN 且用临时库。
  const savedArgv = process.argv;
  const savedDbPath = process.env.DB_PATH;
  const savedLog = console.log;
  let pruneWhere: string;
  process.argv = savedArgv.slice(0, 2);
  process.env.DB_PATH = dbPath;
  console.log = () => {};
  try {
    const mod = (await import("../scripts/prune-noimage-posts.mjs")) as {
      PRUNE_WHERE: string;
    };
    pruneWhere = mod.PRUNE_WHERE;
  } finally {
    process.argv = savedArgv;
    if (savedDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = savedDbPath;
    console.log = savedLog;
  }

  assert.match(pruneWhere, /p\.fingerprint\s+like\s+'manual-%'/i);
  assert.match(pruneWhere, /p\.status\s*=\s*'draft'/i);
  assert.match(pruneWhere, /p\.is_pinned\s*=\s*1/);

  const source = fs.readFileSync(scriptPath, "utf8");
  assert.equal(
    (source.match(/\$\{PRUNE_WHERE\}/g) ?? []).length,
    4,
    "计数/子表统计/候选采集/逐条重校验四处必须共用 PRUNE_WHERE"
  );

  const verify = new Database(dbPath, { readonly: true });
  try {
    const targets = verify
      .prepare(`select p.id from posts p where ${pruneWhere} order by p.id`)
      .all() as Array<{ id: number }>;
    assert.deepEqual(
      targets.map((row) => row.id),
      [1]
    );
  } finally {
    verify.close();
  }
});

/**
 * 时区口径收敛回归（c3-prune-timezone）：prune.mjs / prune-activities.mjs 必须与
 * scripts/prune-stat-events.mjs 的单一口径一致（TZ_OFFSET > SITE_TZ > UTC+8，
 * 时/分越界回退 UTC+8）。夹具用 mock timers 固定 now，避免跨日抖动导致假绿/假红。
 */
function createPruneFixtureDb(dir: string): string {
  const dbPath = path.join(dir, "prune-tz.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE link_clicks (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE source_runs (id INTEGER PRIMARY KEY, started_at TEXT);
    CREATE TABLE push_logs (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE login_codes (id INTEGER PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0, created_at TEXT);
    CREATE TABLE user_ops_log (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE activities (id INTEGER PRIMARY KEY, end_at TEXT);
  `);
  db.close();
  return dbPath;
}

async function importPruneScript(
  script: "prune.mjs" | "prune-activities.mjs",
  caseId: string,
  dbPath: string,
  env: Record<string, string | undefined>,
  argv: string[]
): Promise<string[]> {
  const savedArgv = process.argv;
  const savedLog = console.log;
  const savedEnv: Record<string, string | undefined> = {
    DB_PATH: process.env.DB_PATH,
    TZ_OFFSET: process.env.TZ_OFFSET,
    SITE_TZ: process.env.SITE_TZ,
  };
  const logs: string[] = [];
  process.argv = [savedArgv[0] ?? "node", path.join(root, "scripts", script), ...argv];
  process.env.DB_PATH = dbPath;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    await import(`../scripts/${script}?tz-case=${encodeURIComponent(caseId)}`);
    return logs;
  } finally {
    console.log = savedLog;
    process.argv = savedArgv;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("prune.mjs 时区口径：TZ_OFFSET=15:00 越界回退 UTC+8，30 天窗口内行保留", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-prune-tz-invalid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  t.after(() => t.mock.timers.reset());
  const dbPath = createPruneFixtureDb(dir);
  const db = new Database(dbPath);
  db.prepare("INSERT INTO link_clicks (id, created_at) VALUES (?, ?)").run(
    1,
    "2026-05-16 12:00:00"
  );
  db.prepare("INSERT INTO link_clicks (id, created_at) VALUES (?, ?)").run(
    2,
    "2026-05-15 23:59:59"
  );
  db.close();

  // now=2026-06-15T12:00:00Z，--days 30：
  // UTC+8 cutoff = 2026-05-16 00:00:00（id=1 在窗口内，必须保留）；
  // 未校验越界的 +15:00 会错成 2026-05-17 00:00:00 并误删 id=1。
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-15T12:00:00.000Z") });
  const logs = await importPruneScript(
    "prune.mjs",
    "tz-offset-15-invalid",
    dbPath,
    { TZ_OFFSET: "15:00", SITE_TZ: undefined },
    ["30"]
  );

  assert.ok(
    logs.some((line) => line.includes("截止 2026-05-16 00:00:00")),
    `TZ_OFFSET=15:00 必须回退 UTC+8，实际输出：${logs.join(" | ")}`
  );
  const verify = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(
      verify.prepare("SELECT id FROM link_clicks ORDER BY id").all(),
      [{ id: 1 }],
      "窗口内 id=1 必须保留，窗口外 id=2 必须清理"
    );
  } finally {
    verify.close();
  }
});

test("prune.mjs 时区口径：仅配 SITE_TZ=America/New_York 时按纽约偏移算 cutoff", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-prune-tz-site-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  t.after(() => t.mock.timers.reset());
  const now = Date.parse("2026-06-15T02:00:00.000Z");
  const tzName =
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" })
      .formatToParts(new Date(now))
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  const gm = /^GMT([+-])(\d{2}):?(\d{2})$/.exec(tzName);
  assert.ok(gm, `Intl 未能解析 America/New_York 偏移：${tzName}`);
  const nyOffsetMin = (gm[1] === "-" ? -1 : 1) * (Number(gm[2]) * 60 + Number(gm[3]));
  assert.equal(nyOffsetMin, -240, "固定 now 下纽约应为夏令时 UTC-4");

  const dbPath = createPruneFixtureDb(dir);
  const db = new Database(dbPath);
  db.prepare("INSERT INTO link_clicks (id, created_at) VALUES (?, ?)").run(
    1,
    "2026-05-15 12:00:00"
  );
  db.prepare("INSERT INTO link_clicks (id, created_at) VALUES (?, ?)").run(
    2,
    "2026-05-14 12:00:00"
  );
  db.close();

  // now=2026-06-15T02:00:00Z，--days 30：
  // 纽约 -04:00 cutoff = 2026-05-15 00:00:00（id=1 保留）；
  // 忽略 SITE_TZ 退回 UTC+8 会错成 2026-05-16 00:00:00 并误删 id=1。
  t.mock.timers.enable({ apis: ["Date"], now });
  const logs = await importPruneScript(
    "prune.mjs",
    "site-tz-new-york",
    dbPath,
    { TZ_OFFSET: undefined, SITE_TZ: "America/New_York" },
    ["30"]
  );

  assert.ok(
    logs.some((line) => line.includes("截止 2026-05-15 00:00:00")),
    `仅配 SITE_TZ=America/New_York 必须按 -240 分钟算 cutoff，实际输出：${logs.join(" | ")}`
  );
  const verify = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(
      verify.prepare("SELECT id FROM link_clicks ORDER BY id").all(),
      [{ id: 1 }],
      "按纽约偏移窗口内的 id=1 必须保留"
    );
  } finally {
    verify.close();
  }
});

test("prune-activities.mjs 时区口径：TZ_OFFSET 越界回退与 SITE_TZ IANA 均对齐单一真值", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-prune-act-tz-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  t.after(() => t.mock.timers.reset());
  const dbPath = createPruneFixtureDb(dir);
  const db = new Database(dbPath);
  const insert = db.prepare("INSERT INTO activities (id, end_at) VALUES (?, ?)");
  insert.run(1, "2026-05-16 23:00:00");
  insert.run(2, "2026-05-16 12:00:00");
  insert.run(3, "2026-05-16 04:00:00");
  db.close();

  // now=2026-06-15T12:00:00Z，--retention-days=30：
  // UTC+8 cutoff = 2026-05-16 20:00:00（id=2/id=3 命中，id=1 保留）；
  // 未校验的 +15:00 会错成 2026-05-17 03:00:00（误删 id=1）；
  // 纽约 -04:00 cutoff = 2026-05-16 08:00:00（仅 id=3 命中）。
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-15T12:00:00.000Z") });
  const invalidLogs = await importPruneScript(
    "prune-activities.mjs",
    "act-tz-offset-15-invalid",
    dbPath,
    { TZ_OFFSET: "15:00", SITE_TZ: "America/New_York" },
    ["--retention-days=30"]
  );
  const invalid = JSON.parse(invalidLogs.join("\n")) as {
    cutoff: string;
    timezoneOffsetMinutes: number;
    matched: number;
  };
  assert.equal(invalid.timezoneOffsetMinutes, 480, "TZ_OFFSET 越界必须回退 UTC+8 而非取 SITE_TZ");
  assert.equal(invalid.cutoff, "2026-05-16 20:00:00");
  assert.equal(invalid.matched, 2, "不得把窗口内的 id=1 误判为过期");

  const nyLogs = await importPruneScript(
    "prune-activities.mjs",
    "act-site-tz-new-york",
    dbPath,
    { TZ_OFFSET: undefined, SITE_TZ: "America/New_York" },
    ["--retention-days=30"]
  );
  const ny = JSON.parse(nyLogs.join("\n")) as {
    cutoff: string;
    timezoneOffsetMinutes: number;
    matched: number;
  };
  assert.equal(ny.timezoneOffsetMinutes, -240, "仅配 SITE_TZ 时必须按纽约当前偏移计算");
  assert.equal(ny.cutoff, "2026-05-16 08:00:00");
  assert.equal(ny.matched, 1, "纽约偏移下仅 id=3 过期");
});
