/**
 * 第三方登录的配置、state、身份归一化与平台响应解析不变量。
 * 不联网、不写真实库；源码断言锁住「凭证不泄露 / 回调复用 zh_user / 迁移存在」。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

const { isOAuthEnabled, resolveOAuthConfig, resolveSiteRoot } =
  await import("../src/lib/oauth-config.ts");
const { decodeOAuthState, encodeOAuthState, newOAuthNonce, OAUTH_STATE_TTL_MS } =
  await import("../src/lib/oauth-state.ts");
const {
  displayAccountLabel,
  normalizeOAuthUid,
  oauthDisplayName,
  oauthEmailProvider,
  oauthNameCandidate,
  oauthNameTagged,
  oauthSyntheticEmail,
} = await import("../src/lib/oauth-identity.ts");
const {
  displayNameFromProfile,
  parseFormToken,
  parseJsonpObject,
  parseJsonToken,
  profileErrorCode,
} = await import("../src/lib/oauth-profile.ts");

const FULL_QQ = {
  NEXT_PUBLIC_SITE_URL: "https://xianbaoju.com/",
  QQ_APPID: "qq-id",
  QQ_APPKEY: "qq-key",
};
const FULL_WEIBO = {
  NEXT_PUBLIC_SITE_URL: "https://xianbaoju.com",
  WEIBO_APPKEY: "wb-key",
  WEIBO_APPSECRET: "wb-secret",
};

test("站点根地址：允许 https 根与尾斜杠，拒绝空值/相对地址", () => {
  assert.equal(resolveSiteRoot("https://xianbaoju.com/"), "https://xianbaoju.com");
  assert.equal(resolveSiteRoot("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(resolveSiteRoot("/relative"), "");
  assert.equal(resolveSiteRoot(""), "");
});

test("凭证缺失或站点未配置时入口不可用", () => {
  assert.equal(resolveOAuthConfig("qq", {}), null);
  assert.equal(resolveOAuthConfig("weibo", { QQ_APPID: "x", QQ_APPKEY: "y" }), null);
  assert.equal(resolveOAuthConfig("qq", { NEXT_PUBLIC_SITE_URL: "https://x.test" }), null);
  assert.equal(isOAuthEnabled("qq", FULL_QQ), true);
  assert.equal(isOAuthEnabled("weibo", FULL_QQ), false);
  assert.equal(isOAuthEnabled("weibo", FULL_WEIBO), true);
});

test("QQ/微博配置走各自官方端点，回调地址由站点根生成", () => {
  const qq = resolveOAuthConfig("qq", FULL_QQ)!;
  assert.equal(qq.authorizeUrl, "https://graph.qq.com/oauth2.0/authorize");
  assert.equal(qq.tokenUrl, "https://graph.qq.com/oauth2.0/token");
  assert.equal(qq.tokenMethod, "GET");
  assert.equal(qq.tokenIsJson, false);
  assert.equal(qq.redirectUri, "https://xianbaoju.com/api/auth/qq/callback");
  assert.equal(qq.scope, "get_user_info");

  const wb = resolveOAuthConfig("weibo", FULL_WEIBO)!;
  assert.equal(wb.authorizeUrl, "https://api.weibo.com/oauth2/authorize");
  assert.equal(wb.tokenUrl, "https://api.weibo.com/oauth2/access_token");
  assert.equal(wb.tokenMethod, "POST");
  assert.equal(wb.tokenIsJson, true);
  assert.equal(wb.redirectUri, "https://xianbaoju.com/api/auth/weibo/callback");
});

test("state 往返、篡改、过期与非法字段", () => {
  const secret = "unit-test-secret";
  const now = 1_800_000_000_000;
  const raw = encodeOAuthState(
    {
      provider: "qq",
      next: "/favorites",
      expiresAt: now + OAUTH_STATE_TTL_MS,
      nonce: newOAuthNonce(),
    },
    secret
  );
  const state = decodeOAuthState(raw, secret, now)!;
  assert.equal(state.provider, "qq");
  assert.equal(state.next, "/favorites");
  assert.equal(decodeOAuthState(raw, "other-secret", now), null);
  const dot = raw.lastIndexOf(".");
  const tampered = raw.slice(0, dot + 1) + (raw[dot + 1] === "0" ? "1" : "0") + raw.slice(dot + 2);
  assert.equal(decodeOAuthState(tampered, secret, now), null);
  assert.equal(decodeOAuthState(raw, secret, now + OAUTH_STATE_TTL_MS + 1), null);
  assert.equal(decodeOAuthState("", secret, now), null);
});

test("decodeOAuthState 复用 safeNext：拒绝外域与编码绕过，保留合法站内相对路径", () => {
  const secret = "unit-test-secret";
  const now = 1_800_000_000_000;
  const encode = (next: string) =>
    encodeOAuthState(
      { provider: "qq", next, expiresAt: now + OAUTH_STATE_TTL_MS, nonce: newOAuthNonce() },
      secret
    );
  for (const bad of [
    "//evil.com",
    "///evil.com",
    "//evil.com/path",
    "/\\evil.com",
    "/%2f%2fevil.com",
    "/%2F%2Fevil.com",
    "https://evil.com",
    "/\u0000//evil.com",
  ]) {
    assert.equal(decodeOAuthState(encode(bad), secret, now), null, bad);
  }
  for (const good of [
    "/",
    "/favorites",
    "/p/123?tag=100%",
    "/favorites?from=login#top",
    "/?next=/favorites",
  ]) {
    const state = decodeOAuthState(encode(good), secret, now);
    assert.ok(state, good);
    assert.equal(state!.next, good, good);
    assert.equal(new URL(state!.next, "https://xianbaoju.com").origin, "https://xianbaoju.com");
  }
});

test("第三方 uid 归一化与合成邮箱不回显 uid", () => {
  assert.equal(normalizeOAuthUid("  AB_12-9 "), "AB_12-9");
  assert.equal(normalizeOAuthUid("../admin"), "");
  assert.equal(normalizeOAuthUid("a".repeat(129)), "");
  const email = oauthSyntheticEmail("qq", "0123456789ABCDEF");
  assert.match(email, /^oauth-qq-[0-9a-f]{24}@oauth\.local$/);
  assert.equal(email.includes("0123456789ABCDEF"), false);
  assert.notEqual(oauthSyntheticEmail("qq", "a"), oauthSyntheticEmail("weibo", "a"));
});

test("昵称空值回落中性名，保留字追加平台标记而不是丢弃", () => {
  assert.equal(oauthDisplayName("qq", ""), "QQ 用户");
  assert.equal(oauthDisplayName("weibo", "   "), "微博用户");
  assert.equal(oauthDisplayName("qq", "正常昵称"), "正常昵称");
  assert.equal(oauthDisplayName("qq", "a".repeat(60)).length, 40);
  // 平台昵称不套站内注册名黑名单：空值才回落，命中保留字只加平台标记
  assert.equal(oauthNameCandidate("重复昵称"), "重复昵称");
  assert.equal(oauthNameCandidate("  "), null);
  assert.equal(oauthNameCandidate("线报局"), "线报局");
  assert.equal(oauthDisplayName("weibo", "线报局"), "线报局（微博）");
  assert.equal(oauthDisplayName("qq", "线报局"), "线报局（QQ）");
  assert.equal(oauthDisplayName("weibo", "正常的微博名"), "正常的微博名");
  assert.equal(oauthNameTagged("weibo", "线报局"), true);
  assert.equal(oauthNameTagged("weibo", "正常的微博名"), false);
  assert.equal(oauthNameTagged("weibo", ""), false);
  // 追加标记后总长度仍受控（40 字昵称 + 4 字标记）
  assert.ok(oauthDisplayName("weibo", "线".repeat(60)).length <= 44);
});

test("第三方占位邮箱不当作真实账号展示", () => {
  const email = oauthSyntheticEmail("weibo", "7414145665");
  assert.equal(oauthEmailProvider(email), "weibo");
  assert.equal(oauthEmailProvider(oauthSyntheticEmail("qq", "abc")), "qq");
  assert.equal(oauthEmailProvider("show968@qq.com"), null);
  assert.equal(displayAccountLabel(email), "微博登录");
  assert.equal(displayAccountLabel(oauthSyntheticEmail("qq", "abc")), "QQ 登录");
  assert.equal(displayAccountLabel("show968@qq.com"), "show968@qq.com");
});

test("QQ form token / JSONP openid 与微博 JSON token 解析", () => {
  assert.equal(parseFormToken("access_token=ABC&expires_in=3600"), "ABC");
  assert.equal(parseFormToken("error=150011"), "");
  const me = parseJsonpObject('callback( {"client_id":"1","openid":"OID123"} );')!;
  assert.equal(me.openid, "OID123");
  assert.equal(parseJsonpObject("not json"), null);
  assert.deepEqual(parseJsonToken('{"access_token":"T","uid":"7788"}'), {
    accessToken: "T",
    uid: "7788",
  });
  assert.equal(parseJsonToken('{"error":"x"}'), null);
  assert.equal(displayNameFromProfile("qq", '{"nickname":"小线报"}'), "小线报");
  assert.equal(displayNameFromProfile("weibo", '{"screen_name":"线报君"}'), "线报君");
  // 微博部分返回只有 name 字段，screen_name 优先但 name 必须能兜底
  assert.equal(displayNameFromProfile("weibo", '{"name":"备用昵称"}'), "备用昵称");
  assert.equal(displayNameFromProfile("weibo", '{"screen_name":"优先","name":"备用"}'), "优先");
  assert.equal(displayNameFromProfile("weibo", '\uFEFF{"screen_name":"带BOM"}'), "带BOM");
  assert.equal(displayNameFromProfile("weibo", "broken"), "");
  assert.equal(displayNameFromProfile("weibo", '{"screen_name":"   "}'), "");
});

test("平台 200 + 错误体只暴露错误码，不当作昵称", () => {
  const body = '{"error":"applications over the unaudited use restrictions!","error_code":21321}';
  assert.equal(profileErrorCode(body), "error_21321");
  assert.equal(displayNameFromProfile("weibo", body), "");
  assert.equal(profileErrorCode('{"screen_name":"正常"}'), "");
  assert.equal(profileErrorCode("broken"), "");
});

test("源码接线：不把密钥放到 NEXT_PUBLIC_*，回调复用 zh_user，迁移建立绑定表", () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  const config = read("src/lib/oauth-config.ts");
  const callback = read("src/app/api/auth/[provider]/callback/route.ts");
  const login = read("src/app/(site)/login/page.tsx");
  const migrations = read("src/lib/migrations.ts");

  assert.doesNotMatch(config, /NEXT_PUBLIC_[A-Z0-9_]*(SECRET|TOKEN|APPKEY)/);
  assert.match(callback, /setUserCookie\(userId\)/);
  assert.doesNotMatch(callback, /zh_user\s*=/);
  assert.match(callback, /decodeOAuthState/);
  // 反代下 req.url 可能是 0.0.0.0:3000；所有公开跳转必须基于 redirectUri 推导出的站点根
  assert.match(callback, /new URL\(config\.redirectUri\)\.origin/);
  assert.doesNotMatch(callback, /req\.url/);
  // QQ 取资料只认 oauth_consumer_key(APPID) + openid；用 client_id/uid 会被忽略，昵称回落默认值
  assert.match(callback, /searchParams\.set\("oauth_consumer_key", config\.clientId\)/);
  assert.match(callback, /searchParams\.set\("openid", uid\)/);
  assert.doesNotMatch(callback, /searchParams\.set\("client_id", config\.clientId\)/);
  assert.match(login, /isOAuthEnabled\("qq"\)/);
  assert.match(login, /oauth-login/);
  const start = read("src/app/api/auth/[provider]/start/route.ts");
  assert.match(start, /path: OAUTH_STATE_COOKIE_PATH/);
  assert.match(
    callback,
    /jar\.delete\(\{ name: OAUTH_STATE_COOKIE, path: OAUTH_STATE_COOKIE_PATH \}\)/
  );
  assert.match(migrations, /version: 40/);
  assert.match(migrations, /CREATE TABLE IF NOT EXISTS user_oauth/);
  assert.doesNotMatch(migrations, /access_token/);

  // 资料接口失败或返回错误体时只记分类日志，不能连带把 uid 一起丢弃
  assert.match(callback, /profileIssue/);
  assert.match(callback, /profile name unavailable/);
  assert.match(callback, /profileErrorCode/);
  assert.doesNotMatch(callback, /console\.error\([\s\S]{0,120}accessToken/);
  // 已有绑定且拿到可用昵称时要刷新展示名（含保留字追加的平台标记）
  assert.match(callback, /updateUserNickname/);
  assert.match(callback, /oauthNameCandidate/);
  assert.match(callback, /profile name tagged/);
  // 占位邮箱不是账号，收藏页与设置页都不直接渲染它
  const favorites = read("src/app/(site)/favorites/page.tsx");
  assert.match(favorites, /displayAccountLabel\(user\.email\)/);
  assert.doesNotMatch(favorites, /\{user\.email\}/);
});

/* ---------------- 真实库：v40 迁移与绑定读写 ---------------- */

const TMP_DIR = path.join(os.tmpdir(), `zhxb-oauth-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");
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
  await db.one("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
}

test("v40 迁移建立 user_oauth：绑定唯一且可回查用户", async () => {
  await freshDb();
  const applied = await db.all<{ version: number }>(
    "SELECT version FROM schema_migrations WHERE version = 40"
  );
  assert.equal(applied.length, 1, "v40 必须在首次建库时实际应用");

  const email = oauthSyntheticEmail("qq", "uid-abc-123");
  await queries.createUser(email, "测试用户");
  const user = await queries.findUserByEmail(email);
  assert.ok(user);
  assert.equal(await queries.createOAuthBinding(user!.id, "qq", "uid-abc-123"), true);
  assert.equal(await queries.createOAuthBinding(user!.id, "qq", "uid-abc-123"), false);
  const binding = await queries.findOAuthBinding("qq", "uid-abc-123");
  assert.equal(binding?.user_id, user!.id);
});

test("updateUserNickname 只改昵称列，相同值不产生写入", async () => {
  await freshDb();
  const email = oauthSyntheticEmail("weibo", "uid-refresh");
  await queries.createUser(email, "微博用户");
  const user = await queries.findUserByEmail(email);
  assert.ok(user);
  assert.equal(await queries.updateUserNickname(user!.id, "新昵称"), 1);
  const updated = await queries.getUser(user!.id);
  assert.equal(updated?.nickname, "新昵称");
  assert.equal(updated?.email, email, "刷新昵称不得改邮箱");
  assert.equal(await queries.updateUserNickname(user!.id, "新昵称"), 0);
});
