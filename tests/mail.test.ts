import test from "node:test";
import assert from "node:assert/strict";
import { mailConfig, mailConfigured, sender } from "../src/lib/mail.ts";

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
