/**
 * 备份恢复演练（只读）回归：正常备份可恢复，损坏备份必须判红。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const root = process.cwd();
const script = path.join(root, "scripts/backup-drill.mjs");
const TMP_DIR = path.join(os.tmpdir(), `zhxb-backup-drill-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const BACKUP_DIR = path.join(TMP_DIR, "backups");
let db: DbModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  await db.run(
    `INSERT INTO users (email,nickname,role,password_hash,created_at) VALUES (?,?,?,?,?)`,
    ["drill@example.com", "drill", "user", "hash", "2026-11-26 00:00:00"]
  );
  const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id LIMIT 1");
  await db.run(
    `INSERT INTO posts (channel_id,title,content,status,published_at,created_at) VALUES (?,?,?,'published',?,?)`,
    [Number(channel?.id ?? 1), "drill post", "body", "2026-11-26 00:00:00", "2026-11-26 00:00:00"]
  );
  await db.closeStore();

  const source = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  try {
    await source.backup(path.join(BACKUP_DIR, "zhxb-2026-11-26_00-00-00.db"));
  } finally {
    source.close();
  }
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const run = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: {
      ...process.env,
      DB_PATH: DB_FILE,
      BACKUP_DIR,
      ...env,
    },
    encoding: "utf8",
  });
  const lines = result.stdout.trim().split(/\r?\n/);
  const report = JSON.parse(lines[lines.length - 1] ?? "{}") as {
    ok: boolean;
    errors: string[];
    reportPath: string;
    integrity: string;
    restoredIntegrity: string;
    sourceCounts: Record<string, number>;
    backupCounts: Record<string, number>;
  };
  return { status: result.status, report };
};

test("备份演练：正常备份 integrity ok，复制后仍可打开，报告落盘", () => {
  const outDir = path.join(TMP_DIR, "artifacts-ok");
  const { status, report } = run([`--out-dir=${outDir}`]);
  assert.equal(status, 0, report.errors?.join("; "));
  assert.equal(report.ok, true);
  assert.equal(report.integrity, "ok");
  assert.equal(report.restoredIntegrity, "ok");
  assert.ok(report.sourceCounts.posts >= 1);
  assert.equal(report.sourceCounts.posts, report.backupCounts.posts);
  assert.ok(fs.existsSync(report.reportPath));
});

test("备份演练：损坏/空备份必须判红且给可读原因", () => {
  const outDir = path.join(TMP_DIR, "artifacts-bad");
  const bad = path.join(TMP_DIR, "bad.db");
  fs.writeFileSync(bad, "not a sqlite database");
  const { status, report } = run([`--backup=${bad}`, `--out-dir=${outDir}`]);
  assert.notEqual(status, 0);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /integrity|not a database|file is not a database/i.test(e)));
  assert.ok(fs.existsSync(report.reportPath));
});
