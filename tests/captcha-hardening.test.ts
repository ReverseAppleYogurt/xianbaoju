import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  backoffDecision,
  captchaBackoffKeyCount,
  captchaSubjectDigest,
  checkCaptchaBackoff,
  checkCaptchaSubjectBackoff,
  clearCaptchaFailures,
  clearCaptchaSubjectFailures,
  recordCaptchaFailure,
  recordCaptchaSubjectFailure,
} from "../src/lib/captcha-backoff.ts";
import { verifyCaptchaChallenge } from "../src/lib/captcha-challenge.ts";
import { decodeCaptchaTicket, encodeCaptchaTicket } from "../src/lib/captcha.ts";
import { makeHumanTicket, verifyHumanTicket } from "../src/lib/human-ticket-core.ts";
import { ipPrefix, uaClass } from "../src/lib/req-fingerprint.ts";

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

test("请求指纹只保留粗粒度前缀与 UA 大类", () => {
  assert.equal(ipPrefix("43.143.21.3"), "43.143.21.0/24");
  assert.equal(ipPrefix("2001:db8:1234:5678::1"), "2001:db8:1234::/48");
  // IPv6 同一 /48 的不同写法必须归一到同一前缀，否则票据/限流桶被拆分
  assert.equal(ipPrefix("2001:db8:1234::1"), "2001:db8:1234::/48");
  assert.equal(ipPrefix("2001:0db8:1234:0000:0000:0000:0000:0001"), "2001:db8:1234::/48");
  assert.equal(ipPrefix("2001:DB8:1234:abcd::1"), "2001:db8:1234::/48");
  assert.equal(ipPrefix("2001:db8:1234::1%eth0"), "2001:db8:1234::/48");
  assert.equal(ipPrefix("::ffff:192.0.2.1"), "0:0:0::/48");
  assert.equal(ipPrefix("local"), "local");
  assert.equal(uaClass("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"), "mobile");
  assert.equal(uaClass("GPTBot/1.0"), "bot");
  assert.equal(uaClass("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "desktop");
});

test("zh_hv 票据：伪造、过期、跨网段/UA/浏览器实例均拒绝", () => {
  const now = 1_800_000_000_000;
  const ua = "Mozilla/5.0 (Windows NT 10.0)";
  const vid = "11111111-2222-4333-8444-555555555555";
  const ticket = makeHumanTicket("43.143.21.3", ua, vid, now);
  assert.equal(verifyHumanTicket(ticket, "43.143.21.9", ua, vid, now), true);
  assert.equal(verifyHumanTicket(ticket, "43.143.22.3", ua, vid, now), false);
  assert.equal(verifyHumanTicket(ticket, "43.143.21.3", "Mozilla/5.0 (iPhone)", vid, now), false);
  assert.equal(verifyHumanTicket(ticket, "43.143.21.3", ua, "other-vid", now), false);
  assert.equal(verifyHumanTicket(ticket, "43.143.21.3", ua, "", now), false);
  assert.equal(verifyHumanTicket(ticket, "43.143.21.3", ua, vid, now + 10 * 60_000), false);
  const dot = ticket.lastIndexOf(".");
  const flipped = ticket[dot + 1] === "0" ? "1" : "0";
  assert.equal(
    verifyHumanTicket(
      `${ticket.slice(0, dot + 1)}${flipped}${ticket.slice(dot + 2)}`,
      "43.143.21.3",
      ua,
      vid,
      now
    ),
    false
  );
  assert.equal(verifyHumanTicket("", "43.143.21.3", ua, vid, now), false);
});

test("验证码失败退避：3/6/10 次分别进入 60s/10min/1h 冷却", () => {
  const now = 1_800_000_000_000;
  const at = (secondsAgo: number) => now - secondsAgo * 1000;
  assert.equal(backoffDecision([at(1), at(2)], now).blocked, false);
  assert.equal(backoffDecision([at(1), at(2), at(3)], now).level, 1);
  assert.equal(backoffDecision([at(1), at(2), at(3)], now).retryAfterSec, 57);
  assert.equal(backoffDecision([at(1), at(2), at(3), at(4), at(5), at(6)], now).level, 2);
  assert.equal(
    backoffDecision(
      Array.from({ length: 10 }, (_, i) => at(i + 1)),
      now
    ).level,
    3
  );
  assert.equal(
    backoffDecision(
      Array.from({ length: 10 }, (_, i) => at(3601 + i)),
      now
    ).level,
    0
  );
});

test("验证码失败退避按目标账号/邮箱摘要同时计数，且不落原文", () => {
  const now = 1_800_000_000_000;
  const subject = `c5-${now}-user@example.com`;
  const digest = captchaSubjectDigest(subject);
  assert.match(digest, /^[0-9a-f]{32}$/);
  assert.doesNotMatch(digest, /c5-|user|example|@/i);
  assert.equal(captchaSubjectDigest(null), "");
  assert.equal(captchaSubjectDigest(42), captchaSubjectDigest("u:42"));

  const ip = `203.0.113.${now % 200}`;
  clearCaptchaFailures(ip, subject);
  recordCaptchaFailure(ip, subject, now);
  recordCaptchaFailure(ip, subject, now);
  assert.equal(checkCaptchaBackoff(ip, subject, now).blocked, false);
  recordCaptchaFailure(ip, subject, now);
  assert.equal(checkCaptchaBackoff(ip, subject, now).blocked, true);
  clearCaptchaFailures(ip, subject);
  assert.equal(checkCaptchaBackoff(ip, subject, now).blocked, false);
});

test("无可信 IP 时仍按目标维度退避，且失败桶有容量上界", () => {
  const now = 1_800_100_000_000;
  const subject = `local-subject-${now}`;
  clearCaptchaSubjectFailures(subject);
  recordCaptchaSubjectFailure(subject, now);
  recordCaptchaSubjectFailure(subject, now);
  assert.equal(checkCaptchaSubjectBackoff(subject, now).blocked, false);
  recordCaptchaSubjectFailure(subject, now);
  assert.equal(checkCaptchaSubjectBackoff(subject, now).blocked, true);
  clearCaptchaSubjectFailures(subject);

  for (let i = 0; i < 20_050; i++) {
    recordCaptchaSubjectFailure(`flood-${now}-${i}`, now);
  }
  assert.ok(captchaBackoffKeyCount() <= 20_000, "失败桶必须有上界，防未认证请求打爆内存");
});

test("验证码挑战：无票据早退，答错也消费票据，正确才放行", async () => {
  let consumed = 0;
  let settled = 0;
  const consume = async (id: string, code: string) => {
    consumed++;
    return id === "ticket" && code === "ABCD";
  };
  const onSettled = () => {
    settled++;
  };

  assert.deepEqual(
    await verifyCaptchaChallenge({ ticket: "", input: "ABCD", consume, onSettled }),
    { ok: false, reason: "missing" }
  );
  assert.equal(consumed, 0);
  assert.equal(settled, 0);

  assert.deepEqual(
    await verifyCaptchaChallenge({ ticket: "ticket", input: "ZZZZ", consume, onSettled }),
    { ok: false, reason: "wrong" }
  );
  assert.deepEqual(
    await verifyCaptchaChallenge({ ticket: "ticket", input: " ab cd ", consume, onSettled }),
    { ok: true, reason: "ok" }
  );
  assert.equal(consumed, 2);
  assert.equal(settled, 2);
});

test("评论/反馈已接入人机验证，且验证码失败会强制换图", () => {
  const commentAction = read("src/app/(site)/p/[id]/actions.ts");
  const commentForm = read("src/app/(site)/p/[id]/comment-form.tsx");
  const feedbackAction = read("src/app/(site)/feedback/actions.ts");
  const feedbackPage = read("src/app/(site)/feedback/page.tsx");
  const e2e = read("e2e/comment-form.spec.ts");

  assert.match(commentAction, /requireHumanVerification\(formData, ip, user\?\.id\)/);
  assert.match(feedbackAction, /requireHumanVerification\(formData, ip\)/);
  assert.match(commentForm, /<CaptchaField refreshKey=\{formKey\}/);
  assert.match(
    feedbackPage,
    /<CaptchaField refreshKey=\{sp\.error \? `\$\{sp\.error\}:\$\{randomUUID\(\)\}` : ""\}/
  );
  assert.match(feedbackPage, /captcha: "验证码未通过/);
  assert.match(e2e, /readCaptchaCode\(ticket\)/);
  assert.match(feedbackAction, /async function safePageUrl\(\)/);
  assert.doesNotMatch(feedbackPage, /name="pageUrl"/);

  const guard = read("src/lib/human-guard.ts");
  assert.match(guard, /const local = ip === "local" \|\| ip === "unknown"/);
  assert.match(guard, /if \(!local && \(await hasValidHumanCookie\(ip, ua\)\)\)/);
  assert.match(guard, /recordCaptchaSecEvent\(\{/);
  const events = read("src/lib/captcha-events.ts");
  assert.match(events, /kind: "sec"/);
  assert.match(events, /source: input\.event/);
  const analytics = read("src/app/admin/(protected)/analytics/page.tsx");
  assert.match(analytics, /captcha_fail: "验证码失败"/);
  assert.match(analytics, /captcha_block: "验证码冷却拦截"/);
});

test("验证码退避 subject 不再受用户可填字段控制：评论用登录用户 id，反馈只按 IP", () => {
  const commentAction = read("src/app/(site)/p/[id]/actions.ts");
  const feedbackAction = read("src/app/(site)/feedback/actions.ts");

  // 评论：subject 只取服务端会话里的 user?.id（匿名即 undefined），绝不传 author 昵称
  assert.match(
    commentAction,
    /const user = await currentUser\(\);\s*\n\s*const human = await requireHumanVerification\(formData, ip, user\?\.id\)/
  );
  assert.doesNotMatch(commentAction, /requireHumanVerification\([^)]*\bauthor\b/);
  assert.doesNotMatch(commentAction, /requireHumanVerification\(formData, ip, fields/);
  // 反馈：不再传 contact 作 subject，退避只剩 IP 维度
  assert.match(feedbackAction, /const human = await requireHumanVerification\(formData, ip\);/);
  assert.doesNotMatch(feedbackAction, /requireHumanVerification\([^)]*\bcontact\b/);

  // 运行时：匿名评论（subject=undefined）失败只落攻击者自己的 IP 桶，
  // 他人用相同昵称「匿名」失败不会连带把别的 IP 的匿名评论者打进冷却
  const now = 1_800_200_000_000;
  const attackerIp = `198.51.100.${now % 200}`;
  const victimIp = `192.0.2.${now % 200}`;
  for (let i = 0; i < 10; i++) recordCaptchaFailure(attackerIp, undefined, now);
  assert.equal(checkCaptchaBackoff(attackerIp, undefined, now).blocked, true);
  assert.equal(checkCaptchaBackoff(victimIp, undefined, now).blocked, false);
  // 对照（旧缺陷的机制）：显式同名 subject 会跨 IP 共享桶，另一 IP 用同一昵称 3 次失败即被连带冷却
  const nick = `匿名-${now}`;
  for (let i = 0; i < 3; i++) recordCaptchaFailure(attackerIp, nick, now);
  assert.equal(checkCaptchaBackoff(victimIp, nick, now).blocked, true);
  clearCaptchaFailures(attackerIp, nick);
  clearCaptchaFailures(victimIp, undefined);
  assert.equal(checkCaptchaBackoff(attackerIp, undefined, now).blocked, false);
  assert.equal(checkCaptchaBackoff(victimIp, nick, now).blocked, false);
});

test("算术题备用挑战：统一票据链路，无答案泄露旁路", () => {
  const field = read("src/components/captcha-field.tsx");
  const route = read("src/app/api/captcha/math/route.ts");
  const login = read("src/app/(site)/login/actions.ts");
  const commentAction = read("src/app/(site)/p/[id]/actions.ts");
  const feedbackAction = read("src/app/(site)/feedback/actions.ts");
  const guard = read("src/lib/human-guard.ts");

  assert.match(field, /CAPTCHA_KIND_FIELD/);
  assert.match(field, /换一种验证（算术题）/);
  assert.match(field, /type="hidden" name=\{CAPTCHA_KIND_FIELD\}/);
  assert.match(route, /checkCaptchaLimit\(ip\)/);
  assert.match(route, /insertCaptcha\(id, answer/);
  assert.match(route, /CAPTCHA_COOKIE/);
  assert.match(route, /Cache-Control.*no-store/);
  assert.doesNotMatch(route, /answer:\s*answer/);
  assert.doesNotMatch(route, /console\.\w+\([^)]*answer/);
  assert.match(login, /captchaRejected\(formData, ip, email\)/);
  assert.match(commentAction, /requireHumanVerification\(formData, ip, user\?\.id\)/);
  assert.match(feedbackAction, /requireHumanVerification\(formData, ip\)/);
  assert.doesNotMatch(login, /consumeCaptcha\(id, input\)/);
  assert.doesNotMatch(login, /input\.length === CAPTCHA_LENGTH/);
  assert.match(login, /verifyCaptchaFromFormData\(formData\)/);
  assert.match(guard, /verifyCaptchaFromFormData\(formData\)/);
  assert.doesNotMatch(route, /issueHumanCookie/);
});

test("验证码票据类型绑定：前缀编解码往返，旧无前缀票据按 graphic 兼容", () => {
  const id = "AbC_123-xyz";
  assert.equal(encodeCaptchaTicket(id, "graphic"), `g.${id}`);
  assert.equal(encodeCaptchaTicket(id, "math"), `m.${id}`);
  // 分隔符 "." 必须不被 cookie 序列化的 encodeURIComponent 转义（":" 会变成 %3A 导致 E2E 读错）
  assert.equal(encodeURIComponent(encodeCaptchaTicket(id, "graphic")), `g.${id}`);
  assert.equal(encodeURIComponent(encodeCaptchaTicket(id, "math")), `m.${id}`);
  assert.deepEqual(decodeCaptchaTicket(`g.${id}`), { id, kind: "graphic" });
  assert.deepEqual(decodeCaptchaTicket(`m.${id}`), { id, kind: "math" });
  // 兼容曾使用过的冒号写法（历史/在途票据）：g: / m: 仍按对应类型解码
  assert.deepEqual(decodeCaptchaTicket(`g:${id}`), { id, kind: "graphic" });
  assert.deepEqual(decodeCaptchaTicket(`m:${id}`), { id, kind: "math" });
  // 旧版本 cookie 只有裸 id：必须按 graphic 处理，不能误判成 math
  assert.deepEqual(decodeCaptchaTicket(id), { id, kind: "graphic" });
  assert.deepEqual(decodeCaptchaTicket("legacy-ticket"), {
    id: "legacy-ticket",
    kind: "graphic",
  });
  assert.equal(decodeCaptchaTicket(""), null);
  assert.equal(decodeCaptchaTicket(null), null);
  assert.equal(decodeCaptchaTicket(undefined), null);
  // 前缀为空 id 的畸形票据解出空 id，由 verifyCaptchaChallenge 按 missing 早退
  assert.deepEqual(decodeCaptchaTicket("g."), { id: "", kind: "graphic" });
  assert.deepEqual(decodeCaptchaTicket("m."), { id: "", kind: "math" });
  assert.deepEqual(decodeCaptchaTicket("g:"), { id: "", kind: "graphic" });
  assert.deepEqual(decodeCaptchaTicket("m:"), { id: "", kind: "math" });
});

test("验证码类型由服务端票据决定：两个出图路由写类型前缀，校验端不读表单字段", () => {
  const server = read("src/lib/captcha-challenge-server.ts");
  const graphicRoute = read("src/app/api/captcha/route.ts");
  const mathRoute = read("src/app/api/captcha/math/route.ts");

  assert.match(graphicRoute, /encodeCaptchaTicket\(id,\s*"graphic"\)/);
  assert.match(mathRoute, /encodeCaptchaTicket\(id,\s*"math"\)/);
  // 校验端必须从 cookie 解码类型与真实 id，绝不引用表单里的类型字段
  assert.match(server, /decodeCaptchaTicket\(/);
  assert.match(server, /rules:\s*kind === "math" \? mathCaptchaRules : graphicCaptchaRules/);
  assert.match(server, /ticket:\s*decoded\?\.id/);
  assert.doesNotMatch(server, /CAPTCHA_KIND_FIELD/);
  assert.doesNotMatch(server, /parseCaptchaKind/);
  assert.doesNotMatch(server, /captcha-kind/);
  assert.doesNotMatch(server, /formData\.get\(["']captcha-kind["']\)/);
  // 保持调用点签名不变
  assert.match(server, /export async function verifyCaptchaFromFormData\(formData: FormData\)/);
  // 客户端 UI 仍可继续使用表单字段提示与 parse 导出
  assert.match(
    read("src/lib/captcha.ts"),
    /export\s*\{[\s\S]*parseCaptchaKind[\s\S]*encodeCaptchaTicket/
  );
});
