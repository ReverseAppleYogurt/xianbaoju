import nodemailer from "nodemailer";
import { escapeHtml } from "./html.ts";

type Env = Record<string, string | undefined>;

const PLACEHOLDER_DOMAINS = ["example.com", "example.org", "example.net", "test.com"];
const PLACEHOLDER_MAILBOXES = ["you", "test", "example"];
// 收紧到可用于 mailto 的字符：? # % 等会拼出带 BCC/片段的异常链接
const EMAIL_RE = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** 邮件对外可见配置：绝不把 SMTP 主机/账号/口令带进返回值 */
export function mailConfig(env: Env = process.env): {
  configured: boolean;
  replyTo: string | null;
} {
  const configured = Boolean(env.SMTP_HOST?.trim());
  const email = (env.NEXT_PUBLIC_CONTACT_EMAIL ?? "").trim();
  const at = email.indexOf("@");
  const mailbox = at > 0 ? email.slice(0, at).toLowerCase() : "";
  const domain = at > 0 ? email.slice(at + 1).toLowerCase() : "";
  const usable =
    EMAIL_RE.test(email) &&
    !PLACEHOLDER_MAILBOXES.includes(mailbox) &&
    !PLACEHOLDER_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
  return { configured, replyTo: usable ? email : null };
}

/** SMTP 是否已配置（只有配了才真正发信，否则由调用方决定如何降级） */
export function mailConfigured(env: Env = process.env): boolean {
  return mailConfig(env).configured;
}

function contactHint(): { text: string; html: string } {
  const replyTo = mailConfig().replyTo;
  if (!replyTo) return { text: "", html: "" };
  return {
    text: `\n如需核实，可联系 ${replyTo}。`,
    html: `<p style="color:#888">如需核实，可联系 ${escapeHtml(replyTo)}。</p>`,
  };
}

/**
 * 发送登录验证码。
 *
 * 修复说明：此前这里是个「假实现」——只判断 `SMTP_HOST` 存在就 `console.log` 一行
 * 「请配置 SMTP 发信」然后跳 `?sent=1`，用户看到「请查收邮件」但永远收不到。
 * 也就是说生产环境配了 SMTP 反而比不配更糟（不配至少会明确拒绝登录）。
 */
export async function sendLoginCode(email: string, code: string): Promise<void> {
  const transport = createTransport();
  const hint = contactHint();
  await transport.sendMail({
    ...sender(),
    to: email,
    subject: "线报局登录验证码",
    text: `你的登录验证码是 ${code}，10 分钟内有效。\n\n如非本人操作，请忽略本邮件。${hint.text}`,
    html:
      `<p>你的登录验证码是 <b style="font-size:18px;letter-spacing:2px">${escapeHtml(code)}</b>，` +
      `10 分钟内有效。</p><p style="color:#888">如非本人操作，请忽略本邮件。</p>${hint.html}`,
  });
}

/** 找回密码验证码单独成信：主题与免责声明必须区别于登录码，避免用户在邮箱里混淆。 */
export async function sendPasswordResetCode(email: string, code: string): Promise<void> {
  const transport = createTransport();
  const hint = contactHint();
  await transport.sendMail({
    ...sender(),
    to: email,
    subject: "线报局重置密码验证码",
    text: `你的重置密码验证码是 ${code}，10 分钟内有效。\n\n如非本人操作，请忽略本邮件，你的密码不会被修改。${hint.text}`,
    html:
      `<p>你的重置密码验证码是 <b style="font-size:18px;letter-spacing:2px">${escapeHtml(code)}</b>，` +
      `10 分钟内有效。</p><p style="color:#888">如非本人操作，请忽略本邮件，你的密码不会被修改。</p>${hint.html}`,
  });
}

/** SMTP 传输器（每次新建：邮件频率低，复用连接池反而在 Serverless/长跑进程里难清理）。 */
function createTransport() {
  const host = process.env.SMTP_HOST?.trim();
  if (!host) throw new Error("SMTP_HOST 未配置");
  const port = Number(process.env.SMTP_PORT ?? 465);
  // 465 是隐式 TLS，587 走 STARTTLS；其余端口按非加密处理（内网中继常见）
  const secure = port === 465;
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS ?? "";
  // 容器内 DNS 对 smtp.qq.com 优先返回 AAAA，而容器无 IPv6 外网路由；
  // 不锁 IPv4 时 nodemailer 会先连 IPv6 并卡到超时，验证码邮件永远发不出去。
  // tls.family 在运行时由 tls.connect 透传，但 nodemailer 的类型定义未收录，
  // 故用变量承载选项（避开字面量的 excess property check），并保留 rejectUnauthorized
  // 作为 tls.ConnectionOptions 的已知字段满足弱类型兼容。
  const options = {
    host,
    port,
    secure,
    tls: { family: 4, rejectUnauthorized: true },
    auth: user ? { user, pass } : undefined,
    // 不设超时的话 SMTP 服务器不响应会把整个调用挂住
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  };
  return nodemailer.createTransport(options);
}

export function sender(env: Env = process.env) {
  const host = env.SMTP_HOST?.trim() || "localhost";
  const user = env.SMTP_USER?.trim();
  const from = env.SMTP_FROM?.trim() || user || `no-reply@${host}`;
  const replyTo = mailConfig(env).replyTo;
  return replyTo ? { from, replyTo } : { from };
}

/**
 * 订阅确认信（双 opt-in）：只有点了确认链接才会进发送列表。
 * 带 List-Unsubscribe 头（指向退订页），让邮箱客户端直接给出退订按钮。
 */
export async function sendSubscribeConfirm(
  email: string,
  confirmUrl: string,
  unsubscribeUrl: string
): Promise<void> {
  const transport = createTransport();
  const hint = contactHint();
  await transport.sendMail({
    ...sender(),
    to: email,
    subject: "确认订阅线报局每日精选",
    text: `请点击下面的链接确认订阅：\n${confirmUrl}\n\n确认后每天会收到一封「今日精选」（最多 8 条线报）。\n如非本人操作，请忽略本邮件，不会有任何影响。\n\n退订：${unsubscribeUrl}${hint.text}`,
    html:
      `<p>请点击下面的按钮确认订阅：</p>` +
      `<p><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;padding:10px 20px;background:#1a6ee0;color:#fff;border-radius:6px;text-decoration:none">确认订阅</a></p>` +
      `<p style="color:#888;font-size:13px">确认后每天会收到一封「今日精选」（最多 8 条线报），随时可退订。</p>` +
      `<p style="color:#888;font-size:13px">如非本人操作，请忽略本邮件，不会有任何影响。</p>${hint.html}`,
    headers: {
      // RFC 2369 / RFC 8058：一键退订（邮箱客户端据此显示退订按钮）
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      "Auto-Submitted": "auto-generated",
    },
  });
}

/**
 * 每日精选的群发**不在**这里：它需要独立进程 + flock + 每日上限，
 * 由 scripts/send-digest.mjs（cron）执行，模板与选品复用 src/lib/digest.ts。
 * 刻意不提供「请求内群发」函数——挂在 Next 生命周期里会被超时截断且难以限流。
 */
