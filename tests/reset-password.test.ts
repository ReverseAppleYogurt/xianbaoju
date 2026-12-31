/**
 * 找回密码的数据层与安全不变量。
 *
 * 与 queries.test.ts 同样的隔离方式：DB_PATH 指向临时库，每个用例前重建空库，
 * 不写真实数据库、不发信、不联网。源码断言锁住「用途隔离 / 会话吊销 / 入口接线」。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { stampMinutesAgo } from "../src/lib/format.ts";
import {
  checkResetSendLimit,
  checkResetVerifyLimit,
  penalizeResetVerifyFail,
} from "../src/lib/login-limits.ts";
import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { SCHEMA_SQL } from "../src/lib/schema.ts";
import { decodeUserSession, encodeUserSession } from "../src/lib/session-token.ts";
import { openDatabase } from "../src/lib/sqlite-driver.ts";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-reset-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  assert.ok(Number(row?.id ?? 0) > 0, "空库初始化后应当有默认频道");
}

test("验证码用途隔离：登录码不能重置，重置码不能登录", async () => {
  await freshDb();
  const email = `purpose-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "111111", 10, "login");
  await queries.saveLoginCode(email, "222222", 10, "reset");

  assert.equal(await queries.consumeLoginCode(email, "111111", "reset"), false, "登录码不能改密码");
  assert.equal(await queries.consumeLoginCode(email, "111111", "login"), true);
  assert.equal(await queries.consumeLoginCode(email, "222222", "login"), false, "重置码不能登录");
  assert.equal(await queries.consumeLoginCode(email, "222222", "reset"), true);
  assert.equal(await queries.consumeLoginCode(email, "222222", "reset"), false, "不能重复消费");
});

test("旧库缺省仍为 login：不带 purpose 参数的调用语义不变", async () => {
  await freshDb();
  const email = `legacy-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "333333");
  // code 列已改为 HMAC 摘要（不可按明文码查行），改按 email 取最新一行验证 purpose 缺省值
  const row = await db.one<{ purpose: string }>(
    "SELECT purpose FROM login_codes WHERE email = ? ORDER BY id DESC LIMIT 1",
    [email]
  );
  assert.equal(row?.purpose, "login");
  assert.equal(await queries.consumeLoginCode(email, "333333"), true);
});

test("重置密码：旧哈希 CAS 失败不写入，成功时递增 auth_epoch 吊销旧会话", async () => {
  await freshDb();
  const email = `reset-${Date.now()}@example.com`;
  const oldHash = "scrypt$old";
  const newHash = "scrypt$new";
  const id = await db.insert(
    `INSERT INTO users (email, nickname, role, password_hash, auth_epoch, created_at)
     VALUES (?, ?, 'user', ?, 0, ?)`,
    [email, "reset-user", oldHash, stampMinutesAgo(0)]
  );

  assert.equal(await queries.resetUserPassword(id, newHash, "wrong"), false);
  assert.equal((await queries.getUser(id))?.password_hash, oldHash, "CAS 失败不能改密码");
  assert.equal((await queries.getUser(id))?.auth_epoch, 0, "CAS 失败不能吊销会话");

  assert.equal(await queries.resetUserPassword(id, newHash, oldHash), true);
  const user = await queries.getUser(id);
  assert.equal(user?.password_hash, newHash);
  assert.equal(user?.auth_epoch, 1);
  assert.equal(await queries.resetUserPassword(id, oldHash, oldHash), false, "重放旧哈希必须失败");
  assert.equal((await queries.getUser(id))?.auth_epoch, 1, "重放不能再次递增 epoch");
});

test("改密成功后：该邮箱其它未消费的重置码全部作废", async () => {
  await freshDb();
  const email = `invalidate-${Date.now()}@example.com`;
  await queries.saveLoginCode(email, "444444", 10, "reset");
  await queries.saveLoginCode(email, "555555", 10, "reset");
  await queries.saveLoginCode(email, "666666", 10, "login");

  const invalidated = await queries.invalidateResetCodes(email);
  assert.equal(invalidated, 2);
  assert.equal(await queries.consumeLoginCode(email, "444444", "reset"), false);
  assert.equal(await queries.consumeLoginCode(email, "555555", "reset"), false);
  assert.equal(await queries.consumeLoginCode(email, "666666", "login"), true, "登录码不受影响");
  assert.equal(await queries.invalidateResetCodes(email), 0, "重复调用幂等");
});

test("重置发码限流：同邮箱冷却共享，换 IP 也绕不过；验证失败按邮箱计数", () => {
  const stamp = Date.now();
  const email = `cool-${stamp}@example.com`;
  assert.equal(checkResetSendLimit("203.0.113.10", email), true);
  assert.equal(checkResetSendLimit("203.0.113.10", email), false, "同一邮箱 60 秒冷却");
  assert.equal(checkResetSendLimit("203.0.113.11", email), false, "换 IP 不能绕过邮箱冷却");
  assert.equal(checkResetSendLimit("203.0.113.12", `fresh-${stamp}@example.com`), true);

  const verifyEmail = `verify-${stamp}@example.com`;
  assert.equal(checkResetVerifyLimit("198.51.100.10"), true);
  for (let i = 0; i < 10; i++) {
    assert.equal(penalizeResetVerifyFail(verifyEmail), true, `第 ${i + 1} 次失败应放行`);
  }
  assert.equal(penalizeResetVerifyFail(verifyEmail), false, "第 11 次失败应拒绝");
});

test("v38/v39：老库保留历史行补列，新库二次迁移零应用", async () => {
  const old = openDatabase(":memory:");
  old.exec(`CREATE TABLE login_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, code TEXT NOT NULL,
    expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
  old.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, nickname TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, password_hash TEXT NOT NULL DEFAULT '')`);
  old.run(
    "INSERT INTO login_codes (email,code,expires_at,created_at) VALUES ('a@b.test','111111','2030-01-01','2026-01-01')"
  );
  old.run("INSERT INTO users (email,nickname,created_at) VALUES ('a@b.test','a','2026-01-01')");
  for (const version of [38, 39]) {
    const m = MIGRATIONS.find((x) => x.version === version);
    assert.ok(m, `缺少 v${version}`);
    assert.equal(m.guard?.(old as never), false, `v${version} 老库 guard 应为 false`);
    for (const sql of m.sql) old.run(sql);
    assert.equal(m.guard?.(old as never), true, `v${version} 补列后 guard 应为 true`);
  }
  const legacy = old.exec("SELECT purpose FROM login_codes LIMIT 1")[0]?.values[0]?.[0];
  const epoch = old.exec("SELECT auth_epoch FROM users LIMIT 1")[0]?.values[0]?.[0];
  assert.equal(String(legacy), "login", "历史验证码必须默认为 login");
  assert.equal(Number(epoch), 0, "历史用户 epoch 必须为 0");
  old.close();

  const fresh = openDatabase(":memory:");
  fresh.raw.exec(SCHEMA_SQL);
  const first = await runMigrations(fresh as never);
  for (const version of [38, 39]) {
    assert.ok(first.applied.includes(version), `首次迁移应包含 v${version}`);
  }
  assert.deepEqual((await runMigrations(fresh as never)).applied, [], "二次迁移必须零应用");
  fresh.close();
});

test("会话 payload：epoch 参与签名内容，非法段一律拒绝", () => {
  assert.equal(encodeUserSession(7, 123456, 2), "7.123456.2");
  assert.deepEqual(decodeUserSession("7.123456.2"), {
    userId: 7,
    expiresAt: 123456,
    epoch: 2,
  });
  for (const bad of ["7.123456", "7.123456.2.3", "0.1.2", "7.-1.2", "7.1.-1", "a.1.2"]) {
    assert.equal(decodeUserSession(bad), null, bad);
  }
});

test("接线断言：入口、限流、发信、CAS、epoch 校验与 smoke 路由都在", () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  const actions = read("src/app/(site)/reset-password/actions.ts");
  const userAuth = read("src/lib/user-auth.ts");
  const loginPage = read("src/app/(site)/login/page.tsx");
  const migrations = read("src/lib/migrations.ts");
  const smoke = read("scripts/smoke.mjs");
  const mail = read("src/lib/mail.ts");

  assert.match(actions, /await saveLoginCode\(email, code, 10, "reset"\)/);
  assert.match(actions, /consumeLoginCode\(email, code, "reset"\)/);
  assert.match(actions, /sendPasswordResetCode\(email, code\)/);
  assert.match(actions, /checkResetSendLimit\(ip, email\)/);
  assert.match(actions, /checkResetVerifyLimit\(ip\)/);
  assert.match(actions, /resetUserPassword\(user\.id, hash, user\.password_hash \?\? ""\)/);
  assert.match(actions, /invalidateResetCodes\(email\)/);
  assert.match(actions, /clearUserCookie\(\)/);
  assert.doesNotMatch(actions, /NEXT_PUBLIC_/, "密钥不得进客户端可见变量");

  assert.match(userAuth, /decodeUserSession\(payload\)/);
  assert.match(userAuth, /Number\(user\.auth_epoch \?\? 0\) !== session\.epoch/);
  assert.match(loginPage, /href="\/reset-password">忘记密码？/);
  assert.match(loginPage, /密码已重置，请用新密码登录/);
  assert.match(migrations, /version: 38/);
  assert.match(migrations, /version: 39/);
  assert.match(smoke, /"\/reset-password", 200/);
  assert.match(mail, /subject: "线报局重置密码验证码"/);
});
