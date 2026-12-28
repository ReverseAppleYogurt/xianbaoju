/**
 * U3 用户数据导出/删除回归：迁移、导出范围、删除范围、审计与幂等。
 * 临时库隔离，不碰真实 data/zhxb.db。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const root = process.cwd();
const TMP_DIR = path.join(os.tmpdir(), `zhxb-user-data-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
let db: DbModule;
let queries: QueriesModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  process.env.USER_DATA_AUDIT_SECRET = "test-audit-secret";
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  delete process.env.USER_DATA_AUDIT_SECRET;
});

const count = async (sql: string, params: unknown[] = []) =>
  Number((await db.one<{ c: number }>(sql, params))?.c ?? 0);

async function seed() {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${DB_FILE}${suffix}`, { force: true });
  const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id LIMIT 1");
  const channelId = Number(channel?.id ?? 1);
  const now = "2026-11-25 12:00:00";
  await db.run(
    `INSERT INTO users (id,email,nickname,role,password_hash,created_at)
     VALUES (42,'user@example.com','tester','user','scrypt$secret',?)`,
    [now]
  );
  await db.run(
    `INSERT INTO users (id,email,nickname,role,password_hash,created_at)
     VALUES (43,'other@example.com','other','user','scrypt$secret',?)`,
    [now]
  );
  await db.run(
    `INSERT INTO posts (id,channel_id,title,content,status,published_at,created_at)
                VALUES (1,?,'post','body','published',?,?)`,
    [channelId, now, now]
  );
  await db.run(`INSERT INTO favorites (user_id,post_id,created_at) VALUES (42,1,?),(43,1,?)`, [
    now,
    now,
  ]);
  await db.run(`INSERT INTO read_marks (user_id,post_id,created_at) VALUES (42,1,?)`, [now]);
  await db.run(
    `INSERT INTO login_codes (email,code,expires_at,used,created_at)
                VALUES ('user@example.com','123456',?,0,?)`,
    [now, now]
  );
  await db.run(
    `INSERT INTO push_channels (id,user_id,name,type,config,enabled,created_at)
                VALUES (1,42,'mine','bark','{}',1,?),(2,0,'site','bark','{}',1,?)`,
    [now, now]
  );
  await db.run(
    `INSERT INTO push_logs (channel_id,post_id,type,status,created_at) VALUES (1,1,'new','ok',?)`,
    [now]
  );
  await db.run(
    `INSERT INTO push_subscriptions (endpoint,p256dh,auth,user_id,created_at)
                VALUES ('https://push.example/1','p','a',42,?)`,
    [now]
  );
  await db.run(
    `INSERT INTO push_rules (user_id,kind,value,enabled,created_at)
                VALUES (42,'all','',1,?)`,
    [now]
  );
  await db.run(
    `INSERT INTO email_subscribers (email,token,confirmed_at,created_at)
                VALUES ('user@example.com','secret-token',?,?)`,
    [now, now]
  );
  await db.run(
    `INSERT INTO user_oauth (user_id,provider,provider_uid,created_at)
                VALUES (42,'mock','uid-42',?),(43,'mock','uid-43',?)`,
    [now, now]
  );
}

test("迁移 v20：新库含 user_ops_log，二次迁移幂等", async () => {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${DB_FILE}${suffix}`, { force: true });
  await db.getStore();
  const version = await db.one<{ version: number }>(
    "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1"
  );
  // 期望值跟随迁移清单最大值（原先硬编码 20，新增迁移必漂移；严格度不变：
  // 仍断言「已应用到的版本 == 清单里最高版本」）。2026-11-26 新增 v21/v22 过期字段。
  const latest = (await import("../src/lib/migrations.ts")).MIGRATIONS.reduce(
    (max, m) => Math.max(max, m.version),
    0
  );
  assert.equal(Number(version?.version), latest);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_ops_log"), 0);
  assert.ok(
    await count(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='index' AND name='idx_user_ops_log_user_time'"
    )
  );
});

test("导出：只含目标用户数据，不含密码/登录码明文/推送令牌", async () => {
  await seed();
  const data = await queries.buildUserDataExport(42);
  assert.ok(data);
  assert.equal(data.user.email, "user@example.com");
  assert.equal(data.favorites.length, 1);
  assert.equal(data.readMarks.length, 1);
  assert.equal(data.pushChannels.length, 1);
  assert.equal(data.loginCodeMetadata.length, 1);
  assert.ok(!JSON.stringify(data).includes("scrypt$secret"));
  assert.ok(!JSON.stringify(data).includes("123456"));
  assert.ok(!JSON.stringify(data).includes("secret-token"));
  assert.equal(await queries.buildUserDataExport(9999), null);
});

test("删除：仅删目标用户关联数据，保留站点通道/他人数据；二次删除 not_found", async () => {
  await seed();
  const audit = {
    userId: 42,
    email: "user@example.com",
    operation: "delete" as const,
    requestId: randomUUID(),
    channel: "cli" as const,
    detail: {},
  };
  const counts = await queries.deleteUserAccount(42, "user@example.com", { audit });
  assert.ok(counts);
  assert.equal(counts.users, 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM users WHERE id=42"), 0);
  assert.equal(await count("SELECT COUNT(*) AS c FROM users WHERE id=43"), 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM favorites WHERE user_id=42"), 0);
  assert.equal(await count("SELECT COUNT(*) AS c FROM favorites WHERE user_id=43"), 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=42"), 0);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=43"), 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM push_channels WHERE id=2 AND user_id=0"), 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM push_logs WHERE channel_id=1"), 0);
  assert.equal(
    await count("SELECT COUNT(*) AS c FROM email_subscribers WHERE email='user@example.com'"),
    1
  );

  const again = await queries.deleteUserAccount(42, "user@example.com", { audit });
  assert.equal(again, null);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_ops_log WHERE operation='delete'"), 1);
});

test("删除可选清除邮件订阅，审计不含邮箱原文/IP/UA", async () => {
  await seed();
  await queries.deleteUserAccount(42, "user@example.com", {
    includeEmailSubscription: true,
    audit: {
      userId: 42,
      email: "user@example.com",
      operation: "delete",
      requestId: randomUUID(),
      channel: "web",
      detail: {},
    },
  });
  assert.equal(
    await count("SELECT COUNT(*) AS c FROM email_subscribers WHERE email='user@example.com'"),
    0
  );
  const row = await db.one<{ email_hmac: string; detail: string }>(
    "SELECT email_hmac, detail FROM user_ops_log ORDER BY id DESC LIMIT 1"
  );
  assert.ok(row);
  assert.match(row.email_hmac, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes("user@example.com"));
  assert.ok(!JSON.stringify(row).includes("203.0.113"));
});

test("CLI 演练：导出/删除默认 dry-run，apply 落文件/备份/审计", async () => {
  await seed();
  await db.closeStore();

  const run = (script: string, args: string[]) => {
    const result = spawnSync(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      env: { ...process.env, DB_PATH: DB_FILE, USER_DATA_AUDIT_SECRET: "test-audit-secret" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const lines = result.stdout.trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as {
      mode: string;
      writtenPath?: string;
      backupPath?: string;
      plan?: { oauthBindings?: number; applied?: { users?: number; oauthBindings?: number } };
    };
  };

  const exportDry = run("scripts/export-user-data.mjs", ["--user-id=42", "--json"]);
  assert.equal(exportDry.mode, "dry-run");
  assert.equal(exportDry.writtenPath, "");

  const exportApply = run("scripts/export-user-data.mjs", [
    "--user-id=42",
    "--apply",
    "--json",
    `--out=${path.join(TMP_DIR, "export.json")}`,
  ]);
  assert.equal(exportApply.mode, "apply");
  assert.ok(fs.existsSync(String(exportApply.writtenPath)));
  assert.ok(!JSON.stringify(exportApply).includes("user@example.com"));

  const deleteDry = run("scripts/delete-user-data.mjs", ["--user-id=42", "--json"]);
  assert.equal(deleteDry.mode, "dry-run");
  assert.equal(deleteDry.plan?.oauthBindings, 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=42"), 1);
  assert.equal(fs.existsSync(path.join(TMP_DIR, "test.db.bak-user-dry")), false);

  const deleteApply = run("scripts/delete-user-data.mjs", [
    "--user-id=42",
    "--confirm-email=user@example.com",
    "--apply",
    "--json",
    `--backup-dir=${TMP_DIR}`,
  ]);
  assert.equal(deleteApply.mode, "apply");
  assert.equal(deleteApply.plan?.applied?.users, 1);
  assert.equal(deleteApply.plan?.applied?.oauthBindings, 1);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=42"), 0);
  assert.equal(await count("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=43"), 1);
  assert.ok(fs.existsSync(String(deleteApply.backupPath)));
});
