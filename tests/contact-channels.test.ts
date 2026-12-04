import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  contactChannels,
  isContactEmail,
  isGroupNumber,
  isGroupUrl,
} from "../src/lib/contact-channels.ts";
import { safeExternalHref } from "../src/lib/safe-url.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const readSource = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

test("contactChannels：只返回通过校验的邮箱、群号与 https 群链接", () => {
  const channels = contactChannels({
    email: " service@xianbaoju.com ",
    groupNumber: " 24681357 ",
    groupUrl: " https://qm.qq.com/cgi-bin/qm/qr?k=abc ",
  });

  assert.deepEqual(channels, [
    {
      kind: "email",
      label: "邮箱",
      value: "service@xianbaoju.com",
      href: "mailto:service@xianbaoju.com",
    },
    { kind: "group", label: "QQ群号", value: "24681357" },
    {
      kind: "groupLink",
      label: "群链接",
      value: "https://qm.qq.com/cgi-bin/qm/qr?k=abc",
      href: "https://qm.qq.com/cgi-bin/qm/qr?k=abc",
      external: true,
    },
  ]);
});

test("邮箱：占位值与可污染 mailto 的格式不能进入客服渠道", () => {
  for (const email of ["hello@xianbaoju.com", "contact@xianbaoju.com", "admin@xianbaoju.com"]) {
    assert.equal(isContactEmail(email), true, email);
  }
  for (const email of [
    "not-an-email",
    "a@example.com",
    "a@example.org",
    "a@example.net",
    "a@sub.example.com",
    "a@test.com",
    "you@xianbaoju.com",
    "test@xianbaoju.com",
    "a@x.com?bcc=evil%40evil.com",
    "a@x.com#fragment",
  ]) {
    assert.equal(isContactEmail(email), false, email);
    assert.deepEqual(contactChannels({ email }), [], email);
  }
});

test("QQ群号：5-12 位数字，但拒绝递增与纯重复占位序列", () => {
  assert.equal(isGroupNumber("24681357"), true);
  for (const groupNumber of [
    "1234",
    "1234567890123",
    "12a456",
    "123456",
    "1234567",
    "12345678",
    "123456789",
    "123456789012",
    "11111",
    "888888888888",
  ]) {
    assert.equal(isGroupNumber(groupNumber), false, groupNumber);
    assert.deepEqual(contactChannels({ groupNumber }), [], groupNumber);
  }
});

test("群链接：必须 https 且通过 safeExternalHref，http/javascript 与危险 URL 全部拒绝", () => {
  assert.ok(safeExternalHref("http://qm.qq.com/a")?.startsWith("http://"));
  assert.equal(isGroupUrl("https://qm.qq.com/a"), true);

  for (const groupUrl of [
    "http://qm.qq.com/a",
    "javascript:alert(1)",
    "https://user:pass@qm.qq.com/a",
    "https://127.0.0.1/a",
    "https://qm.qq.com\u0000/a",
  ]) {
    assert.equal(isGroupUrl(groupUrl), false, groupUrl);
    assert.deepEqual(contactChannels({ groupUrl }), [], groupUrl);
  }
});

test("空配置不产出任何渠道或占位文案", () => {
  assert.deepEqual(contactChannels({}), []);
  assert.deepEqual(contactChannels({ email: "  ", groupNumber: "\t", groupUrl: "" }), []);
});

test("页脚、关于页、交流群页、smoke 路由与测试注册都已接入", () => {
  for (const source of [
    "src/components/footer.tsx",
    "src/app/(site)/about/page.tsx",
    "src/app/(site)/about/group/page.tsx",
  ]) {
    assert.match(readSource(source), /contactChannels\s*\(/, source);
  }
  assert.match(readSource("scripts/smoke.mjs"), /\["\/about\/group",\s*200\]/);
  assert.match(
    readSource("package.json"),
    /tests\/mail\.test\.ts tests\/contact-channels\.test\.ts/
  );
});
