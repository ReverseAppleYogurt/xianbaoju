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
const script = path.join(root, "scripts/backfill-price-flag.mjs");

test("价格回填脚本：dry-run 不写库，apply 可重复执行且二次 changed=0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-price-flag-"));
  const dbPath = path.join(dir, "test.db");
  const outDir = path.join(dir, "artifacts");
  const db = new Database(dbPath);
  db.exec(
    `CREATE TABLE posts (
       id INTEGER PRIMARY KEY,
       title TEXT NOT NULL,
       price REAL,
       price_flag TEXT NOT NULL DEFAULT ''
     )`
  );
  const insert = db.prepare("INSERT INTO posts (id, title, price) VALUES (?, ?, ?)");
  insert.run(1, "RAB 睿坡 Electron Pro QDB-811293.33元包邮", 811293.33);
  insert.run(2, "沃尔沃V60 智远 25款 指导价391900元 全款裸车2…", 391900);
  insert.run(3, "金龙鱼乌冬面100g*5袋9.9元", 9.9);
  insert.run(4, "暂无报价", null);
  insert.run(5, "已下架", null);
  db.prepare("UPDATE posts SET price_flag='high' WHERE id=5").run();
  db.close();

  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", script, "--out-dir", outDir, ...args],
      {
        cwd: root,
        env: { ...process.env, DB_PATH: dbPath },
        encoding: "utf8",
      }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const lines = result.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as {
      mode: string;
      scanned: number;
      changed: number;
      byFlag: { high: number; suspect: number; cleared: number };
      backupPath: string;
      after: { high: number; suspect: number };
    };
  };

  const dry = run("--dry-run");
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.changed, 3);
  assert.deepEqual(dry.byFlag, { high: 1, suspect: 1, cleared: 1 });
  assert.equal(dry.backupPath, "");
  {
    const verify = new Database(dbPath, { readonly: true });
    const flags = verify.prepare("SELECT id, price_flag FROM posts ORDER BY id").all() as Array<{
      id: number;
      price_flag: string;
    }>;
    verify.close();
    assert.deepEqual(
      flags.map((row) => row.price_flag),
      ["", "", "", "", "high"]
    );
  }

  const applied = run("--apply");
  assert.equal(applied.mode, "apply");
  assert.equal(applied.changed, 3);
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
  {
    const verify = new Database(dbPath, { readonly: true });
    const flags = verify.prepare("SELECT id, price_flag FROM posts ORDER BY id").all() as Array<{
      id: number;
      price_flag: string;
    }>;
    verify.close();
    assert.deepEqual(
      flags.map((row) => row.price_flag),
      ["suspect", "high", "", "", ""]
    );
  }

  const again = run("--apply");
  assert.equal(again.changed, 0);
  assert.equal(again.after.high, 1);
  assert.equal(again.after.suspect, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});
