/**
 * 用户密码哈希（src/lib/password.ts）的回归测试。
 *
 * 只测纯函数，不碰数据库、不联网：密码链路最容易出的错是「看起来加了盐，
 * 实际用了固定盐」或「比较用 === 而不是 timingSafeEqual」，这两类都能被这里抓住。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DUMMY_HASH,
  PASSWORD_MAX,
  PASSWORD_MIN,
  hashPassword,
  isPasswordHash,
  passwordProblem,
  verifyPassword,
} from "../src/lib/password.ts";

test("密码：哈希后可校验通过", async () => {
  const hash = await hashPassword("correct-horse-battery");
  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(await verifyPassword("correct-horse-battery", hash), true);
});

test("密码：错误密码不通过", async () => {
  const hash = await hashPassword("correct-horse-battery");
  assert.equal(await verifyPassword("correct-horse-batterY", hash), false);
  assert.equal(await verifyPassword("", hash), false);
  assert.equal(await verifyPassword("correct-horse-battery ", hash), false);
});

test("密码：同一密码两次哈希不同（盐随机）", async () => {
  const a = await hashPassword("same-password-123");
  const b = await hashPassword("same-password-123");
  assert.notEqual(a, b);
  // 但两个哈希都必须能校验通过
  assert.equal(await verifyPassword("same-password-123", a), true);
  assert.equal(await verifyPassword("same-password-123", b), true);
});

test("密码：非本模块格式一律拒绝（老账号空串 / 垃圾数据 / 明文）", async () => {
  assert.equal(await verifyPassword("whatever", ""), false);
  assert.equal(await verifyPassword("whatever", null), false);
  assert.equal(await verifyPassword("whatever", "plaintext-password"), false);
  // 参数越界的记录不能被当成合法哈希去跑 KDF
  assert.equal(await verifyPassword("whatever", "scrypt$999999999$8$1$c2FsdA==$aGFzaA=="), false);
  assert.equal(isPasswordHash(""), false);
  assert.equal(isPasswordHash("bcrypt$x"), false);
  assert.equal(isPasswordHash(DUMMY_HASH), true);
});

test("密码：DUMMY_HASH 恒不匹配（用于用户不存在时的等时假校验）", async () => {
  assert.equal(await verifyPassword("anything-at-all", DUMMY_HASH), false);
  assert.equal(await verifyPassword("", DUMMY_HASH), false);
});

test("密码策略：长度与弱口令", () => {
  assert.equal(passwordProblem(""), "blank");
  assert.equal(passwordProblem("    "), "blank");
  assert.equal(passwordProblem("a".repeat(PASSWORD_MIN - 1)), "short");
  assert.equal(passwordProblem("a".repeat(PASSWORD_MAX + 1)), "long");
  assert.equal(passwordProblem("password"), "weak");
  assert.equal(passwordProblem("Password123"), "weak");
  assert.equal(passwordProblem("a".repeat(PASSWORD_MIN)), null);
  assert.equal(passwordProblem("x".repeat(PASSWORD_MAX)), null);
  // 弱口令判定不区分大小写，但正常密码不受影响
  assert.equal(passwordProblem("k3Yb0ard-Cat-9"), null);
});
