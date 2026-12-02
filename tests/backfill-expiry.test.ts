import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = process.cwd();
const script = path.join(root, "scripts/backfill-expiry.mjs");

type Report = {
  mode: string;
  scanned: number;
  changed: number;
  high: number;
  low: number;
  backupPath: string;
  after: number;
};

test("过期回填：high 写时间、low 只写置信度，dry-run 不写库，二次 changed=0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-expiry-"));
  const dbPath = path.join(dir, "test.db");
  const outFile = path.join(dir, "report.txt");
  const db = new Database(dbPath);
  db.exec(
    `CREATE TABLE posts (
       id INTEGER PRIMARY KEY,
       title TEXT NOT NULL,
       content TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL DEFAULT 'published',
       published_at TEXT NOT NULL DEFAULT '',
       expires_at TEXT NOT NULL DEFAULT '',
       expiry_confidence INTEGER NOT NULL DEFAULT 0
     )`
  );
  const insert = db.prepare(
    `INSERT INTO posts (id, title, status, published_at) VALUES (?, ?, ?, ?)`
  );
  insert.run(1, "1元红包，15分钟截止", "published", "2026-11-26 10:00:00");
  insert.run(2, "今晚结束，最后机会", "published", "2026-11-26 10:00:00");
  insert.run(3, "普通好价", "published", "2026-11-26 10:00:00");
  insert.run(4, "15分钟截止", "draft", "2026-11-26 10:00:00");
  db.close();

  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", script, "--out", outFile, ...args],
      { cwd: root, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const lines = result.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as Report;
  };
  const rows = () => {
    const verify = new Database(dbPath, { readonly: true });
    const result = verify
      .prepare("SELECT id, expires_at, expiry_confidence FROM posts ORDER BY id")
      .all() as Array<{ id: number; expires_at: string; expiry_confidence: number }>;
    verify.close();
    return result;
  };

  const dry = run("--dry-run");
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.changed, 2);
  assert.equal(dry.high, 1);
  assert.equal(dry.low, 1);
  assert.equal(dry.backupPath, "");
  assert.ok(fs.existsSync(outFile), "报告须落盘可审计");
  assert.ok(
    rows().every((row) => row.expires_at === "" && row.expiry_confidence === 0),
    "dry-run 绝不能写库"
  );

  const applied = run("--apply");
  assert.equal(applied.changed, 2);
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
  const afterApply = rows();
  assert.equal(afterApply[0].expires_at, "2026-11-26 10:15");
  assert.equal(afterApply[0].expiry_confidence, 2);
  assert.equal(afterApply[1].expires_at, "");
  assert.equal(afterApply[1].expiry_confidence, 1);
  assert.equal(afterApply[2].expiry_confidence, 0);
  assert.equal(afterApply[3].expiry_confidence, 0, "草稿不应被回填");

  const again = run("--apply");
  assert.equal(again.scanned, 1, "无过期线索的已发布帖仍会被扫到，但不应产生变更");
  assert.equal(again.changed, 0);
  assert.deepEqual(rows(), afterApply);

  fs.rmSync(dir, { recursive: true, force: true });
});
