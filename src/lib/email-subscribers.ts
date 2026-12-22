import { randomBytes } from "node:crypto";
import { all, one, run } from "./db";
import { stampMinutesAgo } from "./format";

/**
 * 邮箱格式：local 部分允许常见符号；域名必须是「一个或多个标签 + TLD」，
 * 支持 a@mail.ustc.edu.cn / a@vip.sina.com 这类多级域名（旧正则把 `.` 排除在域名字符类外，
 * 会把高校/企业邮箱直接判非法——评审抓过的真实缺陷）。
 * 不做 RFC 全集校验（正则永远校不全），真实性靠确认邮件。
 */
const EMAIL_RE =
  /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

export function normalizeEmail(raw: unknown): string | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value || value.length > 254) return null;
  return EMAIL_RE.test(value) ? value : null;
}

export type SubscribeOutcome =
  /** 新订阅：已写入但未确认，需点确认邮件才生效 */
  | { status: "pending"; token: string }
  /** 已确认订阅过：不重复发确认信（也可静默不泄漏是否订阅过） */
  | { status: "already"; token: string }
  /** 曾经退订：重新进入待确认，token 不变 */
  | { status: "resubscribe"; token: string }
  | { status: "invalid" };

/**
 * 订阅（双 opt-in）：写库但 confirmed_at 为空，只有点确认链接后才进发送列表。
 * 这样「替他人订阅」只会给对方发一封确认信，不会持续骚扰；也保护发信域信誉。
 * token 同时用于确认与退订（48 hex，不可枚举）；不存 IP/UA。
 */
export async function subscribeEmail(
  rawEmail: string,
  channelSlug = ""
): Promise<SubscribeOutcome> {
  const email = normalizeEmail(rawEmail);
  if (!email) return { status: "invalid" };
  const now = stampMinutesAgo(0);
  const token = randomBytes(24).toString("hex");
  // 原子占坑：先 SELECT 再 INSERT 在并发下两路都看不到对方，后一路必撞 UNIQUE(email)。
  // ON CONFLICT DO NOTHING 后读回胜出行的 token，保证同邮箱并发两路都 resolve 且 token 相等。
  await run(
    `INSERT INTO email_subscribers (email, token, channel_slug, created_at)
     VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING`,
    [email, token, channelSlug.slice(0, 120), now]
  );
  const existing = await one<{
    id: number;
    token: string;
    confirmed_at: string | null;
    unsubscribed_at: string | null;
  }>(`SELECT id, token, confirmed_at, unsubscribed_at FROM email_subscribers WHERE email = ?`, [
    email,
  ]);
  // 理论不可达：UNIQUE 冲突必有胜出行；不静默返回假成功（不泄漏邮箱到日志）
  if (!existing) throw new Error("订阅写入后未找到记录");

  if (!existing.confirmed_at) {
    // 未确认（新订阅或已存在的待确认行）：重发确认信（token 不变）
    return { status: "pending", token: existing.token };
  }
  if (!existing.unsubscribed_at) return { status: "already", token: existing.token };
  // 退订过又想回来：清空退订标记、刷新 created_at（重新开始 30 天确认计时，
  // 否则老行会被 purgeUnconfirmed 当成「长期未确认」删掉，刚发的链接点开即失效）
  await run(
    `UPDATE email_subscribers SET unsubscribed_at = NULL, confirmed_at = NULL, created_at = ? WHERE id = ?`,
    [now, existing.id]
  );
  return { status: "resubscribe", token: existing.token };
}

/** 确认链接有效期（天）：与「未确认 30 天清理」同一窗口，避免文案与实现不一致。 */
const CONFIRM_TTL_DAYS = 30;

/**
 * 确认订阅（幂等）：只有确认过的地址才会收每日精选。
 * 链接有效期 30 天（与清理窗口一致）：过期链接拒绝，用户重新提交即可再收一封。
 */
export async function confirmByToken(token: string): Promise<boolean> {
  if (!/^[0-9a-f]{48}$/.test(token)) return false;
  const row = await one<{
    id: number;
    confirmed_at: string | null;
    unsubscribed_at: string | null;
    created_at: string;
  }>(
    `SELECT id, confirmed_at, unsubscribed_at, created_at FROM email_subscribers WHERE token = ?`,
    [token]
  );
  if (!row) return false;
  if (row.unsubscribed_at) return false; // 已退订的不得靠旧确认链接复活
  if (row.confirmed_at) return true; // 已确认：幂等成功
  // 未确认：链接过期（30 天）就拒绝，与 purgeUnconfirmed 同窗口
  if (row.created_at < stampMinutesAgo(CONFIRM_TTL_DAYS * 24 * 60)) return false;
  await run(`UPDATE email_subscribers SET confirmed_at = ? WHERE id = ?`, [
    stampMinutesAgo(0),
    row.id,
  ]);
  return true;
}

/** token 是否有效且处于「待确认」状态（确认页渲染用）。 */
export async function pendingByToken(token: string): Promise<boolean> {
  if (!/^[0-9a-f]{48}$/.test(token)) return false;
  const row = await one<{
    confirmed_at: string | null;
    unsubscribed_at: string | null;
    created_at: string;
  }>(`SELECT confirmed_at, unsubscribed_at, created_at FROM email_subscribers WHERE token = ?`, [
    token,
  ]);
  // 与 confirmByToken / purgeUnconfirmed 同一口径：只有未退订、未确认且仍在 30 天
  // 有效期内的 token 才算 pending，过期或已确认的都不应再显示成可确认状态
  return Boolean(
    row &&
    !row.unsubscribed_at &&
    !row.confirmed_at &&
    row.created_at >= stampMinutesAgo(CONFIRM_TTL_DAYS * 24 * 60)
  );
}

/** 退订（幂等）：只置 unsubscribed_at，行保留用于防止再次误发。 */
export async function unsubscribeByToken(token: string): Promise<boolean> {
  if (!/^[0-9a-f]{48}$/.test(token)) return false;
  const row = await one<{ id: number; unsubscribed_at: string | null }>(
    `SELECT id, unsubscribed_at FROM email_subscribers WHERE token = ?`,
    [token]
  );
  if (!row) return false;
  if (!row.unsubscribed_at) {
    await run(`UPDATE email_subscribers SET unsubscribed_at = ? WHERE id = ?`, [
      stampMinutesAgo(0),
      row.id,
    ]);
  }
  return true;
}

/** token 是否存在（退订确认页渲染用，不做副作用）。 */
export async function tokenExists(token: string): Promise<boolean> {
  if (!/^[0-9a-f]{48}$/.test(token)) return false;
  const row = await one<{ id: number }>(`SELECT id FROM email_subscribers WHERE token = ?`, [
    token,
  ]);
  return Boolean(row);
}

export type DigestSubscriber = { email: string; token: string };

/**
 * 待发订阅者：必须已确认且未退订；limit 防单次 SMTP 打爆。
 *
 * 排序按「最久没收到过」优先（last_sent_at 升序，从未收过排最前）：只按 id 升序 + LIMIT
 * 会让超过上限的那部分订阅者永远收不到（永久饥饿），评审抓过这个缺陷。
 */
export async function listActiveSubscribers(limit = 2000): Promise<DigestSubscriber[]> {
  return all<DigestSubscriber>(
    `SELECT email, token FROM email_subscribers
      WHERE confirmed_at IS NOT NULL AND unsubscribed_at IS NULL
      ORDER BY COALESCE(last_sent_at, '') ASC, id ASC
      LIMIT ?`,
    [limit]
  );
}

/** 当日发送记录（幂等判断用）：已发过就不再群发。 */
export async function digestRunOf(date: string): Promise<{ sent: number; failed: number } | null> {
  const row = await one<{ sent: number; failed: number }>(
    `SELECT sent, failed FROM digest_runs WHERE digest_date = ?`,
    [date]
  );
  return row ? { sent: Number(row.sent ?? 0), failed: Number(row.failed ?? 0) } : null;
}

export async function markSubscriberSent(email: string): Promise<void> {
  await run(`UPDATE email_subscribers SET last_sent_at = ? WHERE email = ?`, [
    stampMinutesAgo(0),
    email,
  ]);
}

/** 记录一次 digest 结果（一天一行，重复运行覆盖计数，便于观察投递健康度）。 */
export async function recordDigestRun(input: {
  date: string;
  sent: number;
  failed: number;
  skipped: number;
  detail?: string;
}): Promise<void> {
  await run(
    `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(digest_date) DO UPDATE SET
       sent = excluded.sent, failed = excluded.failed,
       skipped = excluded.skipped, detail = excluded.detail`,
    [
      input.date,
      input.sent,
      input.failed,
      input.skipped,
      (input.detail ?? "").slice(0, 500),
      stampMinutesAgo(0),
    ]
  );
}

/**
 * 清理长期未确认的订阅（隐私政策承诺「未确认保留 30 天」）：
 * 只删 confirmed_at 为空且创建超过 30 天的行；已确认/已退订的行保留
 * （退订行用于避免再次误发，政策里已披露）。
 */
export async function purgeUnconfirmed(olderThanDays = 30): Promise<number> {
  const days = Math.min(365, Math.max(1, Math.floor(olderThanDays) || 30));
  const cutoff = stampMinutesAgo(days * 24 * 60);
  const before = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM email_subscribers
      WHERE confirmed_at IS NULL AND unsubscribed_at IS NULL AND created_at < ?`,
    [cutoff]
  );
  await run(
    `DELETE FROM email_subscribers
      WHERE confirmed_at IS NULL AND unsubscribed_at IS NULL AND created_at < ?`,
    [cutoff]
  );
  return Number(before?.c ?? 0);
}

/** 后台只读概况：累计 / 已确认活跃 / 待确认 / 已退订。 */
export async function subscriberStats(): Promise<{
  total: number;
  active: number;
  pending: number;
  unsubscribed: number;
}> {
  const row = await one<{ total: number; active: number; unsub: number }>(
    `SELECT COUNT(*) AS total,
            COUNT(CASE WHEN confirmed_at IS NOT NULL AND unsubscribed_at IS NULL THEN 1 END) AS active,
            COUNT(CASE WHEN unsubscribed_at IS NOT NULL THEN 1 END) AS unsub
       FROM email_subscribers`
  );
  const total = Number(row?.total ?? 0);
  const active = Number(row?.active ?? 0);
  const unsubscribed = Number(row?.unsub ?? 0);
  return { total, active, pending: Math.max(0, total - active - unsubscribed), unsubscribed };
}
