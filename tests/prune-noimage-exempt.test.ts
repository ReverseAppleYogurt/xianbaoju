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
