import nodemailer from "nodemailer";
import { escapeHtml } from "./html.ts";

/** SMTP 是否已配置（只有配了才真正发信，否则由调用方决定如何降级） */
export function mailConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST?.trim());
}

/**
 * 发送登录验证码。
 *
 * 修复说明：此前这里是个「假实现」——只判断 `SMTP_HOST` 存在就 `console.log` 一行
 * 「请配置 SMTP 发信」然后跳 `?sent=1`，用户看到「请查收邮件」但永远收不到。
 * 也就是说生产环境配了 SMTP 反而比不配更糟（不配至少会明确拒绝登录）。
 */
export async function sendLoginCode(email: string, code: string): Promise<void> {
  const host = process.env.SMTP_HOST?.trim();
  if (!host) throw new Error("SMTP_HOST 未配置");

  const port = Number(process.env.SMTP_PORT ?? 465);
  // 465 是隐式 TLS，587 走 STARTTLS；其余端口按非加密处理（内网中继常见）
  const secure = port === 465;
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS ?? "";
  const from = process.env.SMTP_FROM?.trim() || user || `no-reply@${host}`;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user ? { user, pass } : undefined,
    // 不设超时的话 SMTP 服务器不响应会把整个 Server Action 挂住
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });

  await transporter.sendMail({
    from,
    to: email,
    subject: "线报局登录验证码",
    text: `你的登录验证码是 ${code}，10 分钟内有效。\n\n如非本人操作，请忽略本邮件。`,
    html:
      `<p>你的登录验证码是 <b style="font-size:18px;letter-spacing:2px">${escapeHtml(code)}</b>，` +
      `10 分钟内有效。</p><p style="color:#888">如非本人操作，请忽略本邮件。</p>`,
  });
}
