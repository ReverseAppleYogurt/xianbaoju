import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { FTS_SCHEMA_SQL, registerFtsFunctions } from "../src/lib/fts.ts";
import { SqlJsCompat } from "../src/lib/sqlite-driver.ts";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = process.cwd();
const script = path.join(root, "scripts/backfill-platform.mjs");

type Report = {
  mode: string;
  scanned: number;
  changed: number;
  byPlatform: Record<string, number>;
  backupPath: string;
  before: { empty: number };
  after: { empty: number };
};

test("平台回填：dry-run 不写库，apply 只填平台，二次运行 changed=0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-platform-"));
  const dbPath = path.join(dir, "test.db");
  const outDir = path.join(dir, "artifacts");
  const db = new Database(dbPath);
  // 与真实库一致：posts 上有调用 cjk_tokens() 的 FTS 触发器，--apply 的 UPDATE 会触发 posts_fts_au
  registerFtsFunctions(
    new SqlJsCompat(db) as unknown as Parameters<typeof registerFtsFunctions>[0]
  );
  db.exec(
    `CREATE TABLE posts (
       id INTEGER PRIMARY KEY,
       title TEXT NOT NULL,
       content TEXT NOT NULL DEFAULT '',
       source_url TEXT NOT NULL DEFAULT '',
       platform TEXT NOT NULL DEFAULT ''
     )`
  );
  db.exec(FTS_SCHEMA_SQL);
  const insert = db.prepare(
    "INSERT INTO posts (id, title, content, source_url, platform) VALUES (?, ?, ?, ?, ?)"
  );
  insert.run(1, "普通好价", "", "https://item.jd.com/123.html", "");
  insert.run(2, "好券", "天猫超市", "https://example.com/x", "");
  insert.run(3, "无平台线索", "", "https://example.com/y", "");
  insert.run(4, "已是苏宁", "", "https://jd.com/x", "苏宁");
  db.close();

  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", script, "--out-dir", outDir, ...args],
      { cwd: root, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const lines = result.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as Report;
  };
  const platforms = () => {
    const verify = new Database(dbPath, { readonly: true });
    const rows = verify.prepare("SELECT id, platform FROM posts ORDER BY id").all() as Array<{
      id: number;
      platform: string;
    }>;
    verify.close();
    return rows.map((row) => row.platform);
  };
  const ftsPlatforms = () => {
    const verify = new Database(dbPath, { readonly: true });
    const rows = verify
      .prepare("SELECT docid, platform FROM posts_fts ORDER BY docid")
      .all() as Array<{
      docid: number;
      platform: string;
    }>;
    verify.close();
    return rows.map((row) => row.platform);
  };

  const dry = run("--dry-run");
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.scanned, 3);
  assert.equal(dry.changed, 2);
  assert.deepEqual(dry.byPlatform, { 京东: 1, 淘宝: 1 });
  assert.equal(dry.backupPath, "");
  assert.deepEqual(platforms(), ["", "", "", "苏宁"]);

  const applied = run("--apply");
  assert.equal(applied.mode, "apply");
  assert.equal(applied.changed, 2);
  assert.equal(applied.after.empty, 1);
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
  assert.deepEqual(platforms(), ["京东", "淘宝", "", "苏宁"]);
  assert.deepEqual(
    ftsPlatforms(),
    ["京 东", "淘 宝", "", "苏 宁"],
    "--apply 的 UPDATE 必须通过 posts_fts_au 用 cjk_tokens 同步索引"
  );

  const again = run("--apply");
  assert.equal(again.scanned, 1, "无平台线索的那条仍会被扫到，但不应产生变更");
  assert.equal(again.changed, 0);
  assert.deepEqual(platforms(), ["京东", "淘宝", "", "苏宁"]);

  fs.rmSync(dir, { recursive: true, force: true });
});
