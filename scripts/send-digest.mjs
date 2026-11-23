#!/usr/bin/env node
/**
 * 每日精选发送（digest cron）。
 *
 * 设计约束：
 * - 内容供给 1.2 万帖/天 → 只发「过去 24h 最值得点的 8 条」，绝不逐帖推送；
 * - **双 opt-in**：只有 confirmed_at 非空且未退订的地址才发；
 * - **当日幂等**：digest_runs 已有当日 sent>0 的记录就跳过（cron 重跑/手动重跑都不会二次群发）；
 * - **不重复实现**：选品/模板/订阅者查询全部复用 src/lib 的生产代码，
 *   因此必须带 --experimental-strip-types 运行（package.json / digest-cron.sh 已加）；
 * - **公平轮转**：按 last_sent_at 升序取人，避免「永远只发前 N 个、后面的人饿死」；
 * - 单封失败不重试（会被当垃圾源），失败只计数；
 * - 每天最多发 MAX_PER_RUN 封（默认 300）：与登录验证码共用同一个 SMTP 账号时，
 *   免费邮箱有每日收件上限，超限封号会连带打死邮箱登录。放大前必须换独立发信服务；
 * - 无订阅者/无内容/SMTP 未配置都正常跳过，退出码 0；
 * - 退出统一走 run() 的返回值 + 顶层 finally：**不用 process.exit**（会跳过 finally，
 *   导致 closeStore 不执行、管道输出被截断——评审抓过的坑）。
 *
 * 用法：node --experimental-strip-types scripts/send-digest.mjs [--dry-run] [--force]
 * 环境：DB_PATH / SMTP_* / SITE_URL（或 NEXT_PUBLIC_SITE_URL）/ DIGEST_MAX_PER_RUN
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";

// 允许 import 项目里的 .ts（src 的相对 import 不写扩展名，node 的 ESM 解析器会失败，loader 补 .ts）
register(
  pathToFileURL(path.join(process.cwd(), "tests", "support", "loader.mjs")).href,
  import.meta.url
);

const require = createRequire(import.meta.url);

// ---- 环境（直接读 .env.local，不依赖 dotenv；已存在的不覆盖） ----
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    if (process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    }
  }
}
loadEnv(process.env.ENV_FILE || path.join(process.cwd(), ".env.local"));

const DRY = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "data", "zhxb.db");
const SITE = (process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL || "").replace(/\/+$/, "");
const rawMax = Number(process.env.DIGEST_MAX_PER_RUN || 300);
const MAX_PER_RUN = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : 300;

// 站点日期（与 src/lib/format.ts 同口径，默认 UTC+8）
const pad = (n) => String(n).padStart(2, "0");
const OFFSET_RE = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/;
function tzOffsetMinutes() {
  const m = OFFSET_RE.exec((process.env.TZ_OFFSET ?? "").trim());
  if (!m) return 8 * 60;
  const hh = Number(m[2]);
  const mm = Number(m[3] ?? 0);
  if (hh > 14 || mm > 59) return 8 * 60;
  return (m[1] === "-" ? -1 : 1) * (hh * 60 + mm);
}
const shifted = new Date(Date.now() + tzOffsetMinutes() * 60_000);
const today = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(
  shifted.getUTCDate()
)}`;

function unsubscribeUrl(token) {
  return `${SITE}/api/unsubscribe?t=${encodeURIComponent(token)}`;
}

/** 主流程：正常结束返回 0，配置/依赖错误返回 1（由顶层统一 exit）。 */
async function run() {
  if (!fs.existsSync(DB_PATH)) {
    console.error(`[digest] 找不到数据库 ${DB_PATH}`);
    return 1;
  }
  if (!SITE) {
    console.error("[digest] 缺少 SITE_URL / NEXT_PUBLIC_SITE_URL（邮件里的绝对链接需要）");
    return 1;
  }

  // 必须在 import src/lib 前设好：db.ts 在模块初始化时读 DB_PATH
  process.env.DB_PATH = DB_PATH;

  const { buildDigest, digestText, digestHtml } = await import("../src/lib/digest.ts");
  const {
    listActiveSubscribers,
    markSubscriberSent,
    recordDigestRun,
    purgeUnconfirmed,
    digestRunOf,
  } = await import("../src/lib/email-subscribers.ts");

  // 1) 当日幂等：已发过就不再发（--force 可强制重发，仅用于排障）
  const already = await digestRunOf(today);
  if (already && already.sent > 0 && !FORCE) {
    console.log(
      `[digest] ${today} 已发送过（sent=${already.sent} failed=${already.failed}），跳过`
    );
    return 0;
  }

  // 2) 隐私政策承诺「未确认保留 30 天」：每天顺带清理
  if (!DRY) {
    const purged = await purgeUnconfirmed(30).catch(() => 0);
    if (purged > 0) console.log(`[digest] 清理未确认订阅 ${purged} 条（>30 天）`);
  }

  // 3) 取人（按最久未发优先，保证多批次也能轮转到每个人）
  const subscribers = await listActiveSubscribers(MAX_PER_RUN);
  if (!subscribers.length) {
    console.log("[digest] 暂无已确认订阅者，跳过");
    if (!DRY) {
      await recordDigestRun({
        date: today,
        sent: 0,
        failed: 0,
        skipped: 0,
        detail: "no-subscribers",
      });
    }
    return 0;
  }

  // 4) 选品
  const { items } = await buildDigest();
  if (!items.length) {
    console.log("[digest] 过去 24h 无内容，跳过");
    if (!DRY) {
      await recordDigestRun({ date: today, sent: 0, failed: 0, skipped: 0, detail: "no-content" });
    }
    return 0;
  }

  if (DRY) {
    console.log(
      `[digest] DRY-RUN date=${today} subscribers=${subscribers.length} items=${items.length} cap=${MAX_PER_RUN}`
    );
    for (const it of items) console.log(`  - ${it.title} → ${SITE}/p/${it.id}`);
    console.log(
      "\n--- text preview ---\n" +
        digestText(items, SITE, unsubscribeUrl(subscribers[0].token)).slice(0, 700)
    );
    return 0;
  }

  // 5) SMTP
  let nodemailer;
  try {
    nodemailer = require("nodemailer");
  } catch {
    console.error("[digest] 缺少 nodemailer 依赖");
    return 1;
  }
  const host = (process.env.SMTP_HOST || "").trim();
  if (!host) {
    console.log("[digest] SMTP_HOST 未配置，跳过");
    await recordDigestRun({
      date: today,
      sent: 0,
      failed: 0,
      skipped: subscribers.length,
      detail: "smtp-not-configured",
    });
    return 0;
  }
  const port = Number(process.env.SMTP_PORT || 465);
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || "" }
      : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });

  // 6) 发送
  let sent = 0;
  let failed = 0;
  const errors = [];
  for (const sub of subscribers) {
    const unsub = unsubscribeUrl(sub.token);
    try {
      await transport.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER || `no-reply@${host}`,
        to: sub.email,
        subject: `线报局 · 今日精选（${today}）`,
        text: digestText(items, SITE, unsub),
        html: digestHtml(items, SITE, unsub),
        headers: {
          // RFC 2369 / RFC 8058：一键退订（Gmail/Yahoo 2024 起对批量发信的硬要求）
          "List-Unsubscribe": `<${unsub}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          Precedence: "bulk",
          "Auto-Submitted": "auto-generated",
        },
      });
      await markSubscriberSent(sub.email);
      sent += 1;
    } catch (err) {
      failed += 1;
      // 只记前 3 条错误码，且邮箱打码（日志会长期保留）
      if (errors.length < 3) errors.push(`${sub.email.slice(0, 3)}***: ${err.code || err.message}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  await recordDigestRun({
    date: today,
    sent,
    failed,
    skipped: Math.max(0, subscribers.length - sent - failed),
    detail: errors.join(" | "),
  });
  console.log(
    `[digest] date=${today} sent=${sent} failed=${failed} items=${items.length} cap=${MAX_PER_RUN}`
  );
  return 0;
}

let code = 1;
try {
  code = await run();
} catch (err) {
  console.error(`[digest] 未捕获异常：${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  // 不用 process.exit 在 try 内退出：会跳过这里，DB 句柄与监听不释放
  try {
    const { closeStore } = await import("../src/lib/db.ts");
    await closeStore();
  } catch {
    /* 未初始化时关闭失败可忽略 */
  }
}
process.exitCode = code;
