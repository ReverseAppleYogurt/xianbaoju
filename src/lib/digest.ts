import { all } from "./db";
import { escapeHtml } from "./html";
import { stampMinutesAgo } from "./format";

/**
 * 每日精选（digest）：内容供给是 1.2 万帖/天，逐帖推送会立刻把订阅者逼走——
 * 所以只取「过去 24h 里最值得点的 8 条」：优先有点击量的（真实需求信号），
 * 不足时用最新发布补齐，保证每期都有内容。
 *
 * 纯文本 + 极简 HTML 双版：纯文本保证不触发垃圾邮件过滤器，HTML 用内联样式
 * （邮件客户端普遍不支持 <style> 与外链 CSS）。
 */

export type DigestItem = {
  id: number;
  title: string;
  channelName: string;
  price: string;
  publishedAt: string;
};

const LIMIT = 8;

type Row = {
  id: number;
  title: string;
  channel_name: string;
  price: string;
  published_at: string;
};

export async function buildDigest(): Promise<{ items: DigestItem[]; date: string }> {
  const since = stampMinutesAgo(24 * 60);
  // 热度信号：近 24h 的 link_clicks 计数；没有点击的老帖不参与，避免推荐陈货
  const hot = await all<Row>(
    `SELECT p.id, p.title, COALESCE(c.name, '') AS channel_name,
            COALESCE(p.price, '') AS price, p.published_at
       FROM posts p
       LEFT JOIN channels c ON c.id = p.channel_id
       LEFT JOIN (SELECT post_id, COUNT(*) AS n FROM link_clicks
                  WHERE created_at >= ? GROUP BY post_id) k ON k.post_id = p.id
      WHERE p.status = 'published' AND p.published_at >= ?
        AND COALESCE(k.n, 0) > 0
      ORDER BY k.n DESC, p.published_at DESC
      LIMIT ?`,
    [since, since, LIMIT]
  );
  let rows = hot;
  if (rows.length < LIMIT) {
    const marks = rows.map(() => "?").join(",") || "0";
    const fill = await all<Row>(
      `SELECT p.id, p.title, COALESCE(c.name, '') AS channel_name,
              COALESCE(p.price, '') AS price, p.published_at
         FROM posts p LEFT JOIN channels c ON c.id = p.channel_id
        WHERE p.status = 'published' AND p.published_at >= ?
          AND p.id NOT IN (${marks})
        ORDER BY p.published_at DESC
        LIMIT ?`,
      [since, ...rows.map((r) => r.id), LIMIT - rows.length]
    );
    rows = [...rows, ...fill];
  }
  return {
    items: rows.map((r) => ({
      id: Number(r.id),
      title: String(r.title ?? ""),
      channelName: String(r.channel_name ?? ""),
      price: String(r.price ?? ""),
      publishedAt: String(r.published_at ?? ""),
    })),
    date: stampMinutesAgo(0).slice(0, 10),
  };
}

export function digestText(items: DigestItem[], siteUrl: string, unsubscribeUrl: string): string {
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

export function digestHtml(items: DigestItem[], siteUrl: string, unsubscribeUrl: string): string {
  const rows = items
    .map(
      (it) => `<tr><td style="padding:10px 0;border-bottom:1px solid #eee">
  <a href="${escapeHtml(`${siteUrl}/p/${it.id}`)}" style="color:#1a6ee0;text-decoration:none;font-size:15px;line-height:1.5">${escapeHtml(
    it.title
  )}</a>
  <div style="color:#888;font-size:12px;margin-top:4px">${escapeHtml(it.channelName)}${
    it.price ? ` · ${escapeHtml(it.price)}` : ""
  }</div>
</td></tr>`
    )
    .join("\n");

  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f6f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#fff;padding:24px;border-radius:8px">
  <h1 style="font-size:18px;margin:0 0 4px">线报局 · 今日精选</h1>
  <p style="color:#888;font-size:13px;margin:0 0 16px">过去 24 小时最值得点的线报，每天一封，不刷屏。</p>
  <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
  <p style="margin:20px 0 0;font-size:13px"><a href="${escapeHtml(
    siteUrl
  )}/" style="color:#1a6ee0;text-decoration:none">查看全部线报 &rarr;</a></p>
  <p style="margin:20px 0 0;color:#aaa;font-size:11px">你收到这封邮件是因为在本站订阅了每日精选。
  <a href="${escapeHtml(unsubscribeUrl)}" style="color:#aaa">一键退订</a></p>
</div></body></html>`;
}
