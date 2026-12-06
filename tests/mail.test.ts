import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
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

/** 最小 SMTP 服务端：只说发信必需的几个动词，验证码信件内容留在服务端断言，不依赖外部容器。 */
async function fakeSmtp(rejectData = false) {
  const messages: string[] = [];
  const sockets = new Set<net.Socket>();
  let authSeen = false;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("220 localhost fake ESMTP\r\n");
    let buffer = "";
    let inData = false;
    let expectAuthBlob = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (expectAuthBlob) {
          const lineEnd = buffer.indexOf("\r\n");
          if (lineEnd < 0) return;
          buffer = buffer.slice(lineEnd + 2);
          expectAuthBlob = false;
          socket.write("235 OK\r\n");
          continue;
        }
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          messages.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write(rejectData ? "554 simulated failure\r\n" : "250 queued\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd < 0) return;
        const [cmd, arg] = buffer.slice(0, lineEnd).split(" ");
        const verb = cmd.toUpperCase();
        buffer = buffer.slice(lineEnd + 2);
        if (verb === "EHLO" || verb === "HELO") {
          // 不广告 PIPELINING：让 nodemailer 等 354 再发 DATA 正文，避免把 354 当最终响应
          socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
        } else if (verb === "AUTH") {
          // 广告 PLAIN 后 nodemailer 走 AUTH PLAIN <base64>，与生产 SMTP_USER 路径一致
          authSeen = true;
          if ((arg ?? "").toUpperCase() === "PLAIN") socket.write("235 OK\r\n");
          else {
            expectAuthBlob = true;
            socket.write("334 \r\n");
          }
        } else if (verb === "DATA") {
          inData = true;
          socket.write("354 end with CRLF dot CRLF\r\n");
        } else if (verb === "QUIT") {
          socket.write("221 bye\r\n");
          socket.end();
        } else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    messages,
    // 由外层读取：测试断言认证真的走过，而不是只测匿名中继
    get authSeen() {
      return authSeen;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** nodemailer 会把中文主题编码成 =?UTF-8?Q|B?...?=，断言前先还原 */
function decodeHeader(line: string): string {
  return line.replace(/=\?UTF-8\?([QB])\?([^?]+)\?=/g, (_all, enc: string, body: string) =>
    enc === "B"
      ? Buffer.from(body, "base64").toString("utf8")
      : Buffer.from(
          body
            .replace(/_/g, " ")
            .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
              String.fromCharCode(parseInt(hex, 16))
            ),
          "latin1"
        ).toString("utf8")
  );
}

const SMTP_ENV_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
  "NEXT_PUBLIC_CONTACT_EMAIL",
] as const;

async function withSmtpEnv(
  overrides: Partial<Record<(typeof SMTP_ENV_KEYS)[number], string>>,
  run: () => Promise<void>
) {
  const saved = new Map(SMTP_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SMTP_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("sendPasswordResetCode：真实 SMTP 往返送达主题与验证码，且不带出凭据", async () => {
  const smtp = await fakeSmtp();
  try {
    await withSmtpEnv(
      {
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_USER: "smtp-user",
        SMTP_PASS: "smtp-pass-must-never-leak",
        SMTP_FROM: "no-reply@xianbaoju.test",
      },
      async () => {
        await sendPasswordResetCode("reader@xianbaoju.test", "654321");
      }
    );
    assert.equal(smtp.authSeen, true, "生产走 SMTP_USER 认证，测试必须覆盖 AUTH 路径");
    assert.equal(smtp.messages.length, 1, "配了 SMTP 必须真的发出一封邮件");
    const raw = smtp.messages[0];
    assert.match(raw, /654321/);
    const subject = raw.split(/\r?\n/).find((line) => line.startsWith("Subject:")) ?? "";
    assert.match(decodeHeader(subject), /线报局重置密码验证码/);
    assert.doesNotMatch(raw, /smtp-pass-must-never-leak/, "SMTP 口令不得进入邮件正文或头");
  } finally {
    await smtp.close();
  }
});

test("sendPasswordResetCode：SMTP 服务端拒绝时抛错，调用方不会谎报已发送", async () => {
  const smtp = await fakeSmtp(true);
  try {
    await withSmtpEnv({ SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port) }, async () => {
      await assert.rejects(
        () => sendPasswordResetCode("reader@xianbaoju.test", "123456"),
        /554 simulated failure/
      );
    });
  } finally {
    await smtp.close();
  }
});
