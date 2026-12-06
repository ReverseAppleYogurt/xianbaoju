import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mailConfig, mailConfigured, sendPasswordResetCode, sender } from "../src/lib/mail.ts";

test("mailConfig：SMTP_HOST 为空或只有空白时未配置", () => {
  assert.equal(mailConfig({}).configured, false);
  assert.equal(mailConfig({ SMTP_HOST: "" }).configured, false);
  assert.equal(mailConfig({ SMTP_HOST: " \t\n " }).configured, false);
});

test("mailConfig：返回值只含 configured/replyTo，SMTP_PASS 不泄漏", () => {
  const secret = "smtp-pass-must-never-leak";
  const config = mailConfig({
    SMTP_HOST: "smtp.internal",
    SMTP_USER: "smtp-user",
    SMTP_PASS: secret,
    NEXT_PUBLIC_CONTACT_EMAIL: "  reader@digest.invalid  ",
  });
  assert.deepEqual(Object.keys(config).sort(), ["configured", "replyTo"]);
  assert.equal(config.configured, true);
  assert.equal(JSON.stringify(config).includes(secret), false);
});

test("mailConfig：合法联系邮箱去空白后成为 replyTo", () => {
  assert.equal(
    mailConfig({ NEXT_PUBLIC_CONTACT_EMAIL: "  reader@digest.invalid  " }).replyTo,
    "reader@digest.invalid"
  );
  assert.equal(
    mailConfig({ NEXT_PUBLIC_CONTACT_EMAIL: "contact@xianbaoju.com" }).replyTo,
    "contact@xianbaoju.com"
  );
});

test("mailConfig：占位邮箱与非法地址不作为 replyTo", () => {
  for (const email of [
    "you@example.com",
    "test@test.com",
    "admin@example.org",
    "contact@example.net",
    "reader@sub.example.com",
    "not-an-email",
    "a@x.com?bcc=evil%40evil.com",
  ]) {
    assert.equal(mailConfig({ NEXT_PUBLIC_CONTACT_EMAIL: email }).replyTo, null, email);
  }
});

test("sender：只把公开联系邮箱放进 replyTo，不带 SMTP 凭据", () => {
  const headers = sender({
    SMTP_HOST: "smtp.internal",
    SMTP_USER: "smtp-user",
    SMTP_PASS: "smtp-pass-must-never-leak",
    SMTP_FROM: "no-reply@xianbaoju.com",
    NEXT_PUBLIC_CONTACT_EMAIL: "service@xianbaoju.com",
  });
  assert.deepEqual(headers, {
    from: "no-reply@xianbaoju.com",
    replyTo: "service@xianbaoju.com",
  });
  assert.equal(JSON.stringify(headers).includes("smtp-pass-must-never-leak"), false);
  assert.deepEqual(
    sender({ SMTP_HOST: "smtp.internal", NEXT_PUBLIC_CONTACT_EMAIL: "you@example.com" }),
    { from: "no-reply@smtp.internal" }
  );
});

test("mailConfigured：接受注入 env 并委托 mailConfig", () => {
  assert.equal(mailConfigured({ SMTP_HOST: "smtp.internal" }), true);
  assert.equal(mailConfigured({ SMTP_HOST: "   " }), false);
  assert.equal(mailConfigured({}), false);
});

test("重置密码邮件是独立模板：主题可辨、明确非本人操作不改密码", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src/lib/mail.ts"), "utf8");
  const start = source.indexOf("export async function sendPasswordResetCode");
  assert.ok(start > 0, "必须提供独立的重置验证码发信函数");
  const block = source.slice(start, source.indexOf("/** SMTP 传输器", start));
  assert.match(block, /subject: "线报局重置密码验证码"/);
  assert.match(block, /你的密码不会被修改/);
  assert.doesNotMatch(block, /SMTP_PASS/, "邮件内容不得带出 SMTP 凭据");
});

test("sendPasswordResetCode：未配置 SMTP 抛错，绝不静默假成功", async () => {
  const previous = process.env.SMTP_HOST;
  delete process.env.SMTP_HOST;
  try {
    await assert.rejects(
      () => sendPasswordResetCode("reader@example.com", "123456"),
      /SMTP_HOST 未配置/
    );
  } finally {
    if (previous === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previous;
  }
});
