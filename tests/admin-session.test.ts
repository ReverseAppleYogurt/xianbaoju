/**
 * 后台会话令牌纯函数校验回归：proxy 用它豁免 PV 采集，必须与 isAdmin() 同口径。
 * 不依赖 next/headers，可在 node:test 直接跑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

const auth = await import("../src/lib/admin-session.ts");

const SECRET = "test-admin-secret-for-session-token";
const savedSecret = process.env.ADMIN_SECRET;
const savedEpoch = process.env.ADMIN_SESSION_EPOCH;

function token(exp: number, iat: number, secret = SECRET, epoch = "1"): string {
  const payload = `${exp}.${iat}`;
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`admin:${payload}:${epoch}`)
    .digest("base64url");
  return `${payload}.${sig}`;
}

test.before(() => {
  process.env.ADMIN_SECRET = SECRET;
  process.env.ADMIN_SESSION_EPOCH = "1";
});

test.after(() => {
  if (savedSecret === undefined) delete process.env.ADMIN_SECRET;
  else process.env.ADMIN_SECRET = savedSecret;
  if (savedEpoch === undefined) delete process.env.ADMIN_SESSION_EPOCH;
  else process.env.ADMIN_SESSION_EPOCH = savedEpoch;
});

test("verifyAdminSessionToken：有效令牌通过", () => {
  const now = Date.now();
  assert.equal(auth.ADMIN_COOKIE_NAME, "zh_admin");
  assert.equal(auth.verifyAdminSessionToken(token(now + 3_600_000, now)), true);
});

test("verifyAdminSessionToken：缺失 / 格式错 / 伪造签名一律拒绝", () => {
  const now = Date.now();
  assert.equal(auth.verifyAdminSessionToken(undefined), false);
  assert.equal(auth.verifyAdminSessionToken(""), false);
  assert.equal(auth.verifyAdminSessionToken("garbage"), false);
  assert.equal(auth.verifyAdminSessionToken(token(now + 3_600_000, now, "wrong-secret")), false);
  assert.equal(auth.verifyAdminSessionToken(token(now + 3_600_000, now, SECRET, "2")), false);
  const good = token(now + 3_600_000, now).split(".");
  assert.equal(auth.verifyAdminSessionToken(`${good[0]}.${good[1]}.tampered`), false);
});

test("黄金向量：基线 6cb355c 的签名格式固定不变（防重构漂移）", () => {
  // 基线 auth.ts:sign() = createHmac("sha256", secret()).update(`admin:${payload}:${epoch}`).digest("base64url")
  // 固定 secret/epoch/payload，期望值由该公式独立算出；若改格式（前缀/分隔符/编码/epoch）此测试必红。
  // 时效用当前时间（保证 verify 通过），签名格式用固定公式独立算出（锚定格式不漂移）
  const iat = Date.now();
  const exp = iat + 3_600_000;
  const payload = `${exp}.${iat}`;
  const expected = crypto
    .createHmac("sha256", SECRET)
    .update(`admin:${payload}:1`)
    .digest("base64url");
  assert.equal(auth.signSession(payload), expected);
  assert.equal(auth.verifyAdminSessionToken(`${payload}.${expected}`), true);
});

test("issueSessionToken → verifyAdminSessionToken 往返：新登录的 cookie 立即可用", () => {
  const t = auth.issueSessionToken(3_600_000);
  assert.equal(auth.verifyAdminSessionToken(t), true);
  assert.equal(t.split(".").length, 3);
});

test("verifyAdminSessionToken：过期 / 未来签发 / 超绝对寿命一律拒绝", () => {
  const now = Date.now();
  assert.equal(auth.verifyAdminSessionToken(token(now - 1, now - 3_600_000)), false);
  assert.equal(auth.verifyAdminSessionToken(token(now + 3_600_000, now + 120_000)), false);
  assert.equal(auth.verifyAdminSessionToken(token(now + 3_600_000, now - 25 * 3_600_000)), false);
});
