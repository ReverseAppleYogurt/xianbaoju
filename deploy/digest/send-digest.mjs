#!/usr/bin/env node
/**
 * 每日精选发送（digest cron，**在 web 容器内运行**——见 deploy/digest-cron.sh）。
 *
 * 设计约束：
 * - 内容供给 1.2 万帖/天 → 只发「过去 24h 最值得点的 8 条」，绝不逐帖推送；
 * - 双 opt-in：只有 confirmed_at 非空且未退订的地址才发；
 * - 当日幂等：发送前原子占位抢占 digest_runs 当日标记（detail='running'），
 *   重叠执行或进程崩溃都不会二次群发；--force 可覆盖当日标记；
 * - 公平轮转：按 last_sent_at 升序取人，超过单轮上限的不会被永久饿死；
 * - 单封失败不重试（会被当垃圾源）；每天最多 MAX_PER_RUN 封（默认 300）——
 *   与登录验证码共用同一个 SMTP 账号，免费邮箱有日上限，封号会连带打死邮箱登录；
 * - 选品/模板/订阅者读写全部在 scripts/digest-core.mjs（纯 .mjs，容器内可直接跑，
 *   单测 import 同一份，杜绝双实现漂移）；
 * - 退出统一走返回值 + 顶层 try/finally：不用 process.exit（会跳过清理、截断管道输出）。
 *
 * 用法：node scripts/send-digest.mjs [--dry-run] [--force]
 * 环境：DB_PATH / SMTP_* / SITE_URL
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  parseTzOffset,
  pickDigestItems,
  digestText,
  digestHtml,
  listActiveSubscribers,
  purgeUnconfirmed,
  markSent,
  digestRunOf,
  recordRun,
  siteClock,
} from "./digest-core.mjs";

const require = createRequire(import.meta.url);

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
// running 占位的租约窗口（分钟）：超过此时长仍为 detail='running' 视为上一实例崩溃残留，
// 才允许下一轮原子回收；窗口内的重叠实例一律不得抢占，避免二次群发。
// recordRun 写下的完成态 detail 非 'running'（即使 sent=0 且 failed>0 也不会被误抢占）。
const RUN_LEASE_MINUTES = 5;

const clock = siteClock(parseTzOffset(process.env.TZ_OFFSET));
const today = clock.now().slice(0, 10);
const unsubscribeUrl = (token) => `${SITE}/api/unsubscribe?t=${encodeURIComponent(token)}`;

const contactEmail = (process.env.NEXT_PUBLIC_CONTACT_EMAIL || "").trim();
const contactAt = contactEmail.indexOf("@");
const contactMailbox = contactAt > 0 ? contactEmail.slice(0, contactAt).toLowerCase() : "";
const contactDomain = contactAt > 0 ? contactEmail.slice(contactAt + 1).toLowerCase() : "";
const placeholderDomains = ["example.com", "example.org", "example.net", "test.com"];
const replyTo =
  /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(contactEmail) &&
  !["you", "test", "example"].includes(contactMailbox) &&
  !placeholderDomains.some((d) => contactDomain === d || contactDomain.endsWith(`.${d}`))
    ? contactEmail
    : "";

/**
 * 原子占位抢占当日发送名额：单条 UPSERT，避免「先查后写」在重叠执行时两路都通过。
 * 非 --force 时已有成功/已完成记录（含 sent=0,failed>0 且 detail 非 'running'）不抢占；
 * 仅当 running 占位超过 RUN_LEASE_MINUTES 租约时才回收；--force 无条件覆盖。
 */
function claimRun(db) {
  const now = clock.now();
  const sql = FORCE
    ? `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
       VALUES (?, 0, 0, 0, 'running', ?)
       ON CONFLICT(digest_date) DO UPDATE SET
         sent = 0, failed = 0, skipped = 0, detail = 'running', created_at = excluded.created_at`
    : `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
       VALUES (?, 0, 0, 0, 'running', ?)
       ON CONFLICT(digest_date) DO UPDATE SET
         sent = 0, failed = 0, skipped = 0, detail = 'running', created_at = excluded.created_at
       WHERE digest_runs.sent = 0
         AND digest_runs.detail = 'running'
         AND digest_runs.created_at < ?`;
  const params = FORCE ? [today, now] : [today, now, clock.ago(RUN_LEASE_MINUTES)];
  return db.prepare(sql).run(...params).changes === 1;
}

/**
 * 早退路径写完成态：绝不覆盖另一实例持有的 detail='running' 租约。
 * 抢占成功后收尾用 digest-core 的 recordRun，正常覆盖本进程的 running 占位。
 */
function recordEarlyExit(db, { date, sent, failed, skipped, detail, stamp }) {
  db.prepare(
    `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(digest_date) DO UPDATE SET sent=excluded.sent, failed=excluded.failed,
       skipped=excluded.skipped, detail=excluded.detail
     WHERE digest_runs.detail != 'running'`
  ).run(date, sent, failed, skipped, String(detail || "").slice(0, 500), stamp);
}

async function run(db) {
  // 3) 取人
  const subscribers = listActiveSubscribers(db, MAX_PER_RUN);
  if (!subscribers.length) {
    console.log("[digest] 暂无已确认订阅者，跳过");
    if (!DRY) {
      recordEarlyExit(db, {
        date: today,
        sent: 0,
        failed: 0,
        skipped: 0,
        detail: "no-subscribers",
        stamp: clock.now(),
      });
    }
    return 0;
  }

  // 4) 选品
  const items = pickDigestItems(db, clock.ago(24 * 60));
  if (!items.length) {
    console.log("[digest] 过去 24h 无内容，跳过");
    if (!DRY) {
      recordEarlyExit(db, {
        date: today,
        sent: 0,
        failed: 0,
        skipped: 0,
        detail: "no-content",
        stamp: clock.now(),
      });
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
    recordEarlyExit(db, {
      date: today,
      sent: 0,
      failed: 0,
      skipped: subscribers.length,
      detail: "smtp-not-configured",
      stamp: clock.now(),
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

  // 6) 发送前原子抢占当日名额（dry-run 已提前返回，不写任何标记）
  if (!claimRun(db)) {
    const already = digestRunOf(db, today);
    console.log(
      `[digest] ${today} 已发送过（sent=${already?.sent ?? 0} failed=${already?.failed ?? 0}），跳过`
    );
    return 0;
  }

  // 清理未确认（隐私政策承诺 30 天）：仅在抢占成功后写库，避免重叠实例误删
  const purged = purgeUnconfirmed(db, clock.ago(30 * 24 * 60));
  if (purged > 0) console.log(`[digest] 清理未确认订阅 ${purged} 条（>30 天）`);

  let sent = 0;
  let failed = 0;
  const errors = [];
  for (const sub of subscribers) {
    const unsub = unsubscribeUrl(sub.token);
    try {
      await transport.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER || `no-reply@${host}`,
        ...(replyTo ? { replyTo } : {}),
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
      markSent(db, sub.email, clock.now());
      sent += 1;
    } catch (err) {
      failed += 1;
      if (errors.length < 3) errors.push(`${sub.email.slice(0, 3)}***: ${err.code || err.message}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  recordRun(db, {
    date: today,
    sent,
    failed,
    skipped: Math.max(0, subscribers.length - sent - failed),
    detail: errors.join(" | "),
    stamp: clock.now(),
  });
  console.log(
    `[digest] date=${today} sent=${sent} failed=${failed} items=${items.length} cap=${MAX_PER_RUN}`
  );
  return failed > 0 ? 1 : 0;
}

let code = 1;
let db = null;
try {
  if (!fs.existsSync(DB_PATH)) throw new Error(`找不到数据库 ${DB_PATH}`);
  if (!SITE) throw new Error("缺少 SITE_URL（邮件里的绝对链接需要）");
  const Database = require("better-sqlite3");
  db = new Database(DB_PATH);
  db.pragma("busy_timeout = 5000");
  code = await run(db);
} catch (err) {
  console.error(`[digest] 失败：${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  try {
    db?.close();
  } catch {
    /* 忽略关闭异常 */
  }
}
process.exitCode = code;
