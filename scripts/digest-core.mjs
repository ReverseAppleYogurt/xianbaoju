/**
 * 每日精选的核心逻辑（纯 .mjs，只依赖调用方传入的 better-sqlite3 实例）。
 *
 * 为什么独立成文件：生产在**容器内**跑 scripts/send-digest.mjs（镜像里没有 src/ 的 .ts
 * 源码，standalone 是打包产物），而单测要测到**同一份**选品 SQL 与模板。
 * 因此这里不 import src/lib，只接收 db；测试用临时库直接调用，生产用真库调用——
 * 一份实现，两条调用路径，不存在「测试保护的是永不部署的那份代码」的漂移（评审抓过）。
 */

export const DIGEST_LIMIT = 8;

const escapeHtml = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c]
  );

/**
 * 选品：过去 24h「有点击」的优先（真实需求信号），不足用最新发布补齐。
 * @param {import("better-sqlite3").Database} db
 * @param {string} since 站点墙钟时间下界（'YYYY-MM-DD HH:MM:SS'）
 * @returns {Array<{id:number,title:string,channelName:string,price:string}>}
 */
export function pickDigestItems(db, since, limit = DIGEST_LIMIT) {
  const hot = db
    .prepare(
      `SELECT p.id, p.title, COALESCE(c.name, '') AS channel_name,
              COALESCE(p.price, '') AS price
         FROM posts p
         LEFT JOIN channels c ON c.id = p.channel_id
         LEFT JOIN (SELECT post_id, COUNT(*) AS n FROM link_clicks
                    WHERE created_at >= ? GROUP BY post_id) k ON k.post_id = p.id
        WHERE p.status = 'published' AND p.published_at >= ? AND COALESCE(k.n, 0) > 0
        ORDER BY k.n DESC, p.published_at DESC LIMIT ?`
    )
    .all(since, since, limit);

  let rows = hot;
  if (rows.length < limit) {
    const marks = rows.map(() => "?").join(",") || "0";
    const fill = db
      .prepare(
        `SELECT p.id, p.title, COALESCE(c.name, '') AS channel_name,
                COALESCE(p.price, '') AS price
           FROM posts p LEFT JOIN channels c ON c.id = p.channel_id
          WHERE p.status = 'published' AND p.published_at >= ? AND p.id NOT IN (${marks})
          ORDER BY p.published_at DESC LIMIT ?`
      )
      .all(since, ...rows.map((r) => r.id), limit - rows.length);
    rows = [...rows, ...fill];
  }

  return rows.map((r) => ({
    id: Number(r.id),
    title: String(r.title ?? ""),
    channelName: String(r.channel_name ?? ""),
    price: String(r.price ?? ""),
  }));
}

export function digestText(items, siteUrl, unsubscribeUrl) {
  const lines = items.map(
    (it, i) =>
      `${i + 1}. ${it.channelName ? `[${it.channelName}] ` : ""}${it.title}${
        it.price ? `（${it.price}）` : ""
      }\n   ${siteUrl}/p/${it.id}`
  );
  return [
    "线报局 · 今日精选",
    "",
    "过去 24 小时最值得点的线报：",
    "",
    ...lines,
    "",
    "——",
    `完整线报流：${siteUrl}/`,
    `一键退订：${unsubscribeUrl}`,
  ].join("\n");
}

export function digestHtml(items, siteUrl, unsubscribeUrl) {
  const rows = items
    .map(
      (it) => `<tr><td style="padding:10px 0;border-bottom:1px solid #eee">
  <a href="${escapeHtml(`${siteUrl}/p/${it.id}`)}" style="color:#1a6ee0;text-decoration:none;font-size:15px;line-height:1.5">${escapeHtml(
    it.title
  )}</a>
  <div style="color:#888;font-size:12px;margin-top:4px">${escapeHtml(it.channelName)}${
    it.price ? ` · ${escapeHtml(it.price)}` : ""
  }</div></td></tr>`
    )
    .join("\n");

  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f6f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#fff;padding:24px;border-radius:8px">
<h1 style="font-size:18px;margin:0 0 4px">线报局 · 今日精选</h1>
<p style="color:#888;font-size:13px;margin:0 0 16px">过去 24 小时最值得点的线报，每天一封，不刷屏。</p>
<table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
<p style="margin:20px 0 0;font-size:13px"><a href="${escapeHtml(siteUrl)}/" style="color:#1a6ee0;text-decoration:none">查看全部线报 &rarr;</a></p>
<p style="margin:20px 0 0;color:#aaa;font-size:11px">你收到这封邮件是因为在本站订阅了每日精选。
<a href="${escapeHtml(unsubscribeUrl)}" style="color:#aaa">一键退订</a></p>
</div></body></html>`;
}

// ---- 订阅者读写（生产脚本用；单测用同一份实现） ----

/** 待发订阅者：已确认且未退订；按「最久没收到过」优先，避免超过单轮上限的人被永久饿死。 */
export function listActiveSubscribers(db, limit) {
  return db
    .prepare(
      `SELECT email, token FROM email_subscribers
        WHERE confirmed_at IS NOT NULL AND unsubscribed_at IS NULL
        ORDER BY COALESCE(last_sent_at, '') ASC, id ASC
        LIMIT ?`
    )
    .all(limit);
}

/** 清理长期未确认（隐私政策承诺 30 天）：只删未确认、未退订且创建超过 N 天的行。 */
export function purgeUnconfirmed(db, cutoff, rawCutoff) {
  const count = db
    .prepare(
      `SELECT COUNT(*) AS c FROM email_subscribers
        WHERE confirmed_at IS NULL AND unsubscribed_at IS NULL AND created_at < ?`
    )
    .get(cutoff).c;
  db.prepare(
    `DELETE FROM email_subscribers
      WHERE confirmed_at IS NULL AND unsubscribed_at IS NULL AND created_at < ?`
  ).run(cutoff);
  return Number(count ?? 0);
}

export function markSent(db, email, stamp) {
  db.prepare(`UPDATE email_subscribers SET last_sent_at = ? WHERE email = ?`).run(stamp, email);
}

export function digestRunOf(db, date) {
  const row = db.prepare(`SELECT sent, failed FROM digest_runs WHERE digest_date = ?`).get(date);
  return row ? { sent: Number(row.sent ?? 0), failed: Number(row.failed ?? 0) } : null;
}

export function recordRun(db, { date, sent, failed, skipped, detail, stamp }) {
  db.prepare(
    `INSERT INTO digest_runs (digest_date, sent, failed, skipped, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(digest_date) DO UPDATE SET sent=excluded.sent, failed=excluded.failed,
       skipped=excluded.skipped, detail=excluded.detail`
  ).run(date, sent, failed, skipped, String(detail || "").slice(0, 500), stamp);
}

/** 站点墙钟（UTC+8 或 TZ_OFFSET），供脚本与测试共用，避免两边各写一份偏移解析。 */
export function siteClock(tzOffset) {
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (ms) => {
    const d = new Date(ms + tzOffset * 60_000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
      d.getUTCHours()
    )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };
  return {
    now: (ms = Date.now()) => fmt(ms),
    ago: (minutes, ms = Date.now()) => fmt(ms - minutes * 60_000),
  };
}

export function parseTzOffset(raw) {
  const m = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/.exec(String(raw ?? "").trim());
  if (!m) return 8 * 60;
  const hh = Number(m[2]);
  const mm = Number(m[3] ?? 0);
  if (hh > 14 || mm > 59) return 8 * 60;
  return (m[1] === "-" ? -1 : 1) * (hh * 60 + mm);
}
