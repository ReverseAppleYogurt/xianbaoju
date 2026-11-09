import webpush from "web-push";
import { run } from "./db";
import { bumpPushFail, getEnabledPushChannels, getPushSubscriptions, logPush } from "./queries";
import type { FeedPost, PushChannel } from "./types";

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag?: string;
};

type Config = Record<string, string>;

function parseConfig(channel: PushChannel): Config {
  try {
    return JSON.parse(channel.config || "{}") as Config;
  } catch {
    return {};
  }
}

function postPayload(post: FeedPost): PushPayload {
  const bits = [post.channel_name, post.platform].filter(Boolean).join(" · ");
  return {
    title: `[${post.channel_prefix}] ${post.title}`.slice(0, 60),
    body: `${bits}${post.price ? ` · ￥${post.price}` : ""}`,
    url: `/p/${post.id}`,
    tag: `post-${post.id}`,
  };
}

function absolute(path: string): string {
  const base = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
  return path.startsWith("http") ? path : `${base}${path}`;
}

/* ------------------------------- senders ------------------------------- */

async function sendBark(cfg: Config, p: PushPayload) {
  const key = cfg.key?.trim();
  if (!key) throw new Error("缺少 Bark KEY");
  const server = (cfg.server || "https://api.day.app").replace(/\/$/, "");
  const url = `${server}/${encodeURIComponent(key)}/${encodeURIComponent(p.title)}/${encodeURIComponent(
    p.body
  )}?url=${encodeURIComponent(absolute(p.url))}&group=zihaixb`;
  const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
}

async function sendNtfy(cfg: Config, p: PushPayload) {
  const topic = cfg.topic?.trim();
  if (!topic) throw new Error("缺少 ntfy topic");
  const server = (cfg.server || "https://ntfy.sh").replace(/\/$/, "");
  const res = await fetch(`${server}/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      Title: encodeURIComponent(p.title),
      Tags: "moneybag",
      Click: absolute(p.url),
    },
    body: p.body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
}

async function sendDingtalk(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少钉钉 webhook");
  await postJson(cfg.webhook, {
    msgtype: "markdown",
    markdown: {
      title: p.title,
      text: `### ${p.title}\n\n${p.body}\n\n[查看线报](${absolute(p.url)})`,
    },
  });
}

async function sendFeishu(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少飞书 webhook");
  await postJson(cfg.webhook, {
    msg_type: "interactive",
    card: {
      header: { title: { tag: "plain_text", content: p.title } },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: p.body } },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "查看线报" },
              url: absolute(p.url),
              type: "primary",
            },
          ],
        },
      ],
    },
  });
}

async function sendWecom(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少企微 webhook");
  await postJson(cfg.webhook, {
    msgtype: "markdown",
    markdown: { content: `**${p.title}**\n${p.body}\n[查看线报](${absolute(p.url)})` },
  });
}

async function sendWebpush(_cfg: Config, p: PushPayload) {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) throw new Error("未配置 VAPID 密钥");
  // 优先用运营方配置；否则退到本站 https 域名（web-push 要求 mailto: 或 https://），
  // 两者都没有时用中性本地值，绝不把 example.com 这类示例地址带进生产请求。
  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  const subject =
    process.env.VAPID_SUBJECT?.trim() ||
    (/^https:\/\//.test(site) ? site : "mailto:admin@localhost");
  webpush.setVapidDetails(subject, publicKey, privateKey);

  const subs = await getPushSubscriptions();
  if (!subs.length) throw new Error("没有已订阅的浏览器");
  let ok = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ ...p, url: absolute(p.url) }),
        { TTL: 3600 }
      );
      ok++;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        await run(`DELETE FROM push_subscriptions WHERE endpoint = ?`, [sub.endpoint]);
      }
    }
  }
  if (!ok) throw new Error("全部订阅已失效");
}

/* ------------------------------- dispatch ------------------------------- */

export async function sendToChannel(channel: PushChannel, payload: PushPayload) {
  const cfg = parseConfig(channel);
  switch (channel.type) {
    case "bark":
      return sendBark(cfg, payload);
    case "ntfy":
      return sendNtfy(cfg, payload);
    case "dingtalk":
      return sendDingtalk(cfg, payload);
    case "feishu":
      return sendFeishu(cfg, payload);
    case "wecom":
      return sendWecom(cfg, payload);
    case "webpush":
      return sendWebpush(cfg, payload);
    default:
      throw new Error(`未知通道类型：${channel.type}`);
  }
}

function matches(channel: PushChannel, post: FeedPost): boolean {
  const cfg = parseConfig(channel);
  if (cfg.channelSlug && cfg.channelSlug !== post.channel_slug) return false;
  if (cfg.minPrice && Number(cfg.minPrice) > (post.price ?? 0)) return false;
  if (cfg.keywords) {
    const words = cfg.keywords.split(/[,，\s]+/).filter(Boolean);
    if (words.length && !words.some((w) => post.title.includes(w))) return false;
  }
  return true;
}

export async function dispatchPost(post: FeedPost) {
  const channels = await getEnabledPushChannels();
  if (!channels.length) return { sent: 0, failed: 0 };

  const payload = postPayload(post);
  let sent = 0;
  let failed = 0;

  for (const channel of channels) {
    if (!matches(channel, post)) continue;
    try {
      await sendToChannel(channel, payload);
      sent++;
      await logPush({
        channelId: channel.id,
        postId: post.id,
        type: channel.type,
        status: "ok",
        detail: payload.title,
      });
    } catch (err) {
      failed++;
      const message = (err as Error).message;
      await logPush({
        channelId: channel.id,
        postId: post.id,
        type: channel.type,
        status: "error",
        detail: message,
      });
      await bumpPushFail(channel.id, /HTTP 4\d\d|401|403|404/.test(message));
    }
  }

  return { sent, failed };
}

export async function testChannel(channel: PushChannel) {
  try {
    await sendToChannel(channel, {
      title: "[测试] 线报局推送连通性",
      body: `通道：${channel.name}（${channel.type}）`,
      url: "/",
    });
    await logPush({
      channelId: channel.id,
      postId: 0,
      type: channel.type,
      status: "ok",
      detail: "测试推送",
    });
    return { ok: true as const, message: "已发送，请检查接收端" };
  } catch (err) {
    const message = (err as Error).message;
    await logPush({
      channelId: channel.id,
      postId: 0,
      type: channel.type,
      status: "error",
      detail: message,
    });
    return { ok: false as const, message };
  }
}
