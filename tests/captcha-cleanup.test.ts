/**
 * U2 C6：验证码定时清理回归。
 * 用临时 SQLite 库覆盖 dry-run / apply / 幂等三态，不碰生产库。
 */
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
const script = path.join(root, "scripts/prune-captchas.mjs");

const pad = (n: number) => String(n).padStart(2, "0");
function stampMinutesAgo(minutes: number): string {
  const d = new Date(Date.now() - minutes * 60_000 + 8 * 60 * 60_000);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

test("验证码清理：dry-run 不删，apply 只删已用/过期超 1 小时，二次 changed=0", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhxb-captcha-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));

  const dbPath = path.join(dir, "test.db");
  const outDir = path.join(dir, "artifacts");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE captchas (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    "INSERT INTO captchas (id, code, expires_at, used, created_at) VALUES (?, ?, ?, ?, ?)"
  );
  const now = stampMinutesAgo(0);
  insert.run("used-fresh", "AAAA", stampMinutesAgo(-180), 1, now);
  insert.run("old-expired", "BBBB", stampMinutesAgo(90), 0, now);
  insert.run("used-old", "CCCC", stampMinutesAgo(180), 1, now);
  insert.run("recent-expired", "DDDD", stampMinutesAgo(30), 0, now);
  insert.run("fresh", "EEEE", stampMinutesAgo(-180), 0, now);
  db.close();

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, "--out-dir", outDir, ...args], {
      cwd: root,
      env: { ...process.env, DB_PATH: dbPath, TZ_OFFSET: "8" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const lines = result.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as {
      mode: string;
      matched: number;
      changed: number;
      deleted: number;
      backupPath: string;
      reportPath: string;
      before: { total: number; used: number; expiredUnused: number };
      after: { total: number; used: number; expiredUnused: number };
    };
  };
  const ids = () => {
    const verify = new Database(dbPath, { readonly: true });
    try {
      return verify
        .prepare("SELECT id FROM captchas ORDER BY id")
        .all()
        .map((r: { id: string }) => r.id);
    } finally {
      verify.close();
    }
  };

  const dry = run();
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.matched, 3);
  assert.equal(dry.changed, 3);
  assert.equal(dry.deleted, 0);
  assert.equal(dry.backupPath, "");
  assert.ok(fs.existsSync(dry.reportPath), "dry-run 也应落报告 JSON");
  assert.equal(JSON.parse(fs.readFileSync(dry.reportPath, "utf8")).mode, "dry-run");
  assert.deepEqual(ids(), ["fresh", "old-expired", "recent-expired", "used-fresh", "used-old"]);

  const applied = run("--apply");
  assert.equal(applied.mode, "apply");
  assert.equal(applied.matched, 3);
  assert.equal(applied.changed, 3);
  assert.equal(applied.deleted, 3);
  assert.deepEqual(ids(), ["fresh", "recent-expired"]);
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
  assert.ok(fs.existsSync(applied.reportPath));
  assert.deepEqual(applied.before, { total: 5, used: 2, expiredUnused: 1 });
  assert.deepEqual(applied.after, { total: 2, used: 0, expiredUnused: 0 });

  const again = run("--apply");
  assert.equal(again.changed, 0);
  assert.equal(again.deleted, 0);
  assert.deepEqual(ids(), ["fresh", "recent-expired"]);
});

test("验证码清理已接入每日 cron（独立调度，不影响主 cron 时区）", () => {
  const wrapper = fs.readFileSync(path.join(root, "deploy/captcha-prune-cron.sh"), "utf8");
  const setup = fs.readFileSync(path.join(root, "deploy/setup-server.sh"), "utf8");
  assert.match(wrapper, /scripts\/prune-captchas\.mjs --apply/);
  assert.match(wrapper, /\/app\/data\/\*\) DB_FROM_ENV=/);
  assert.match(wrapper, /flock -n 9/);
  assert.match(setup, /cron\.d\/xianbaoju-captchas/);
  assert.match(setup, /30 3 \* \* \* root .*captcha-prune-cron\.sh/);
});
