import test from "node:test";
import assert from "node:assert/strict";
import {
  INSECURE_SESSION_TTL_MS,
  SESSION_TTL_MS,
  resolveCookieSecure,
  sessionTtlMs,
} from "../src/lib/cookie-secure.ts";

/**
 * 会话 Cookie 的 Secure 判定（2026-11-24）。
 *
 * 回归背景：`src/lib/user-auth.ts` 曾写死 `secure: NODE_ENV === "production"`，
 * 而生产是纯 http（443 未监听），浏览器直接丢弃 Set-Cookie → 用户登录永远失败。
 * 现在改为跟随 `x-forwarded-proto`（nginx 用 `$scheme` 覆盖，客户端伪造无效）。
 * 这条测试就是防止有人改回 NODE_ENV 判定。
 */

test("https 请求：无论 NODE_ENV 都加 Secure", () => {
  assert.equal(resolveCookieSecure("https", "production"), true);
  assert.equal(resolveCookieSecure("https", "development"), true);
  assert.equal(resolveCookieSecure("HTTPS", undefined), true);
  assert.equal(resolveCookieSecure(" https ", "test"), true);
});

test("http 请求：生产环境也不加 Secure（否则浏览器丢弃 Cookie）", () => {
  assert.equal(resolveCookieSecure("http", "production"), false);
  assert.equal(resolveCookieSecure("HTTP", "production"), false);
  assert.equal(resolveCookieSecure("http", "development"), false);
});

test("多段 X-Forwarded-Proto 只取首段（防 https,http 绕过）", () => {
  assert.equal(resolveCookieSecure("https, http", "production"), true);
  assert.equal(resolveCookieSecure("http, https", "production"), false);
  assert.equal(resolveCookieSecure(" , https", "production"), true);
});

test("缺少/非法头部时回退 NODE_ENV（本机直连与脚本调用的既有行为）", () => {
  assert.equal(resolveCookieSecure(null, "production"), true);
  assert.equal(resolveCookieSecure(undefined, "production"), true);
  assert.equal(resolveCookieSecure("", "production"), true);
  assert.equal(resolveCookieSecure(null, "development"), false);
  assert.equal(resolveCookieSecure("ftp", "production"), true);
  assert.equal(resolveCookieSecure("ftp", "development"), false);
});

test("会话寿命随协议变化：https 14 天，http 降到 12 小时", () => {
  assert.equal(sessionTtlMs(true), SESSION_TTL_MS);
  assert.equal(sessionTtlMs(false), INSECURE_SESSION_TTL_MS);
  assert.equal(SESSION_TTL_MS, 14 * 24 * 60 * 60 * 1000);
  assert.equal(INSECURE_SESSION_TTL_MS, 12 * 60 * 60 * 1000);
  // 明文链路必须明显短于加密链路，且不超过 1 天
  assert.ok(INSECURE_SESSION_TTL_MS < SESSION_TTL_MS);
  assert.ok(INSECURE_SESSION_TTL_MS <= 24 * 60 * 60 * 1000);
  assert.ok(INSECURE_SESSION_TTL_MS >= 60 * 60 * 1000, "过短会让用户频繁重新登录");
});
