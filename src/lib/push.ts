import webpush from "web-push";
import { run } from "./db";
import { stampMinutesAgo } from "./format";
import {
  bumpPushFail,
  getAllPushRules,
  getEnabledPushChannels,
  getPushSubscriptions,
  getRecentPushedPosts,
  logPush,
} from "./queries";
import {
  assertChannelPolicyConfig,
  findRecentSimilarPush,
  isQuietHours,
  normalizeMergeWindow,
  parseChannelPolicy,
  siteMinutesNow,
} from "./push-policy";
import { shouldNotify, type PushRule, type PushTarget } from "./push-rules";
import { assertPublicUrlDeep } from "./ssrf";
import type { FeedPost, PushChannel } from "./types";

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag?: string;
};

type Config = Record<string, string>;

const PUSH_CHANNEL_TYPES = new Set(["bark", "ntfy", "dingtalk", "feishu", "wecom", "webpush"]);

export function isAllowedPushChannelType(type: string): boolean {
  return PUSH_CHANNEL_TYPES.has(type);
}

/** markdown 渠道（钉钉/企微/飞书 lark_md）不能直接拼用户可控文本，否则可注入链接/图片 */
function mdSafe(text: string): string {
  return String(text ?? "").replace(/([\\`*_{}[\]()#|<>~])/g, "\\$1");
}

/**
 * 推送通道配置的出站地址与必填字段校验。
 * 后台新增通道与 /api/push/test 必须共用同一口径，否则「测试接口安全、入库后每次采集真发请求」。
 */
export async function assertPushChannelConfig(
  config: Record<string, unknown>,
  type?: string
): Promise<void> {
  for (const key of ["server", "webhook", "url", "endpoint", "host"]) {
    const value = config[key];
    // DNS 解析复查：字符串层看不出「公网域名 A 记录指向 127.0.0.1/169.254.169.254」，
    // 与采集/短链/图片代理同一口径（2026-11-17 扫描：推送通道是唯一停在字符串层的出站口）
    if (typeof value === "string" && value.trim()) await assertPublicUrlDeep(value.trim());
  }
  if (type) {
    const requiredFields: Record<string, string> = {
      bark: "key",
      ntfy: "topic",
      dingtalk: "webhook",
      feishu: "webhook",
      wecom: "webhook",
    };
    const field = requiredFields[type];
    if (field) {
      const value = config[field];
      if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 ${field}`);
    }
  }
  // 免打扰时段与合并窗口无论 type 均校验新键格式；空/缺省通过
  assertChannelPolicyConfig(config);
}

/** 302/303/307/308：fetch 用 redirect:"manual" 时需要逐跳复查（同 fetchers.ts） */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 浏览器订阅 endpoint 只接受各厂商推送服务：否则 /api/push/subscribe 就成了
 * 「让服务器向任意 https 地址发请求」的半盲 SSRF。订阅与退订必须共用同一口径，
 * 不能出现「订阅时拦得住、取消时放任意 URL」。
 */
const PUSH_SUBSCRIBE_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
  ".notify.windows.com",
];

const PUSH_KEY_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 严格 base64url 解码：只接受 base64url 字符集（可带末尾 "=" 填充，容忍标准 padding），
 * 拒绝空串、内部填充、超长输入与非规范长度。Buffer.from(..., "base64url") 对非法字符
 * 是静默忽略的，所以必须先做字符集/长度白名单，否则 "!!!" 之类也能「解码成功」。
 */
function decodePushKeyBase64Url(raw: unknown): Buffer | null {
  if (typeof raw !== "string") return null;
  // 真实 p256dh 87 字符、auth 22 字符；512 上限足够宽容又能挡住超大垃圾负载
  if (raw.length === 0 || raw.length > 512) return null;
  let value = raw;
  const padding = value.match(/=+$/);
  if (padding) {
    if (padding[0].length > 2) return null;
    // 带填充时必须符合标准 base64 的 4 字符对齐
    if (raw.length % 4 !== 0) return null;
    value = value.slice(0, -padding[0].length);
  }
  if (!value || !PUSH_KEY_BASE64URL_RE.test(value) || value.length % 4 === 1) return null;
  return Buffer.from(value, "base64url");
}

/**
 * Web Push 订阅密钥材料校验（POST /api/push/subscribe 入库前调用）。
 * 标准 RFC 8292/Web Push：p256dh = 未压缩 P-256 公钥（65 字节，首字节 0x04），
 * auth = 16 字节共享认证密钥；两者在 JSON 里都是 base64url。
 * 只校验格式/长度，不做曲线点合法性证明（发送端 web-push 会再处理）。
 */
export function isValidPushSubscriptionKeyMaterial(p256dh: unknown, auth: unknown): boolean {
  const publicKey = decodePushKeyBase64Url(p256dh);
  if (!publicKey || publicKey.length !== 65 || publicKey[0] !== 0x04) return false;
  const authSecret = decodePushKeyBase64Url(auth);
  return Boolean(authSecret && authSecret.length === 16);
}

export function isAllowedPushSubscriptionEndpoint(endpoint: string): boolean {
  if (!endpoint.startsWith("https://") || endpoint.length > 600) return false;
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return false;
  }
  return PUSH_SUBSCRIBE_HOSTS.some((h) => (h.startsWith(".") ? host.endsWith(h) : host === h));
}

/**
 * 推送出站 fetch：关掉底层自动跳转并逐跳做 DNS 复查。
 * 只用 assertPushChannelConfig 在入库时校验配置串是不够的——采集时 dispatchPost 会
 * 重放已落库配置，且源站一个 302 就能把请求导向 169.254.169.254（元数据凭据泄露）。
 */
async function guardedFetch(url: string, init: RequestInit): Promise<Response> {
  await assertPublicUrlDeep(url);
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(current, { ...init, redirect: "manual" });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`);
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new Error(`重定向地址不合法：${location}`);
      }
      if (hop === 3) throw new Error("重定向超过 3 跳，已中止");
      await assertPublicUrlDeep(next, undefined, { rejectNonDefaultPort: true });
      current = next;
      continue;
    }
    return res;
  }
  throw new Error("重定向超过 3 跳，已中止");
}

/**
 * 分发时每帖都会查一次规则；5 秒短缓存把「一次采集 50 条 = 50 次全表读」压成 1 次。
 * 用户改规则后由 action 主动失效，最多 5 秒延迟。
 */
const rulesCache = ((
  globalThis as { __zhxbPushRulesCache?: { at: number; rules: PushRule[] } }
).__zhxbPushRulesCache ??= { at: 0, rules: [] });

export function invalidatePushRulesCache(): void {
  rulesCache.at = 0;
}

async function getAllPushRulesCached(): Promise<PushRule[]> {
  const now = Date.now();
  if (now - rulesCache.at < 5000) return rulesCache.rules;
  const rules = await getAllPushRules();
  rulesCache.at = now;
  rulesCache.rules = rules;
  return rules;
}

/** 用户级合并窗口的本进程已发标题缓存（挂 globalThis 防热更新重置，设上限防泄漏） */
type PushMergeRecord = { at: number; title: string; price: number | null };
const PUSH_MERGE_CACHE_MAX = 500;
const PUSH_MERGE_CACHE_TTL_MS = 3600_000; // 与 normalizeMergeWindow 上限一致
const mergeCache = ((
  globalThis as { __zhxbPushMergeCache?: Map<string, PushMergeRecord> }
).__zhxbPushMergeCache ??= new Map());

function prunePushMergeCache(now = Date.now()): void {
  for (const [endpoint, rec] of mergeCache) {
    if (now - rec.at > PUSH_MERGE_CACHE_TTL_MS) mergeCache.delete(endpoint);
  }
  while (mergeCache.size >= PUSH_MERGE_CACHE_MAX) {
    const oldest = mergeCache.keys().next().value;
    if (oldest === undefined) break;
    mergeCache.delete(oldest);
  }
}

function parseConfig(channel: PushChannel): Config {
  try {
    return JSON.parse(channel.config || "{}") as Config;
  } catch {
    return {};
  }
}

/** 推送标题上限：Bark / 钉钉 / 飞书都在 60 字上下截断，这里统一收口并补省略号 */
const PUSH_TITLE_MAX = 60;

function clipPushTitle(text: string): string {
  const chars = Array.from(text);
  return chars.length > PUSH_TITLE_MAX ? `${chars.slice(0, PUSH_TITLE_MAX).join("")}…` : text;
}

function postPayload(post: FeedPost): PushPayload {
  const bits = [post.channel_name, post.platform].filter(Boolean).join(" · ");
  return {
    // 入库标题放宽到 120 字后，硬切 slice(0,60) 会把推送标题切成断头串（没有省略号）
    title: clipPushTitle(`[${post.channel_prefix}] ${post.title}`),
    body: `${bits}${post.price ? ` · ￥${post.price}` : ""}`,
    url: `/p/${post.id}`,
    tag: `post-${post.id}`,
  };
}

/** 测试推送复用同一 payload：配置里的 keywords 整串写进正文，兼容群机器人「自定义关键词」安全设置 */
export function buildPushTestPayload(channel: PushChannel): PushPayload {
  const cfg = parseConfig(channel);
  const keywords = typeof cfg.keywords === "string" && cfg.keywords.trim() ? cfg.keywords : "";
  return {
    title: "[测试] 线报局推送连通性",
    body: `通道：${channel.name}（${channel.type}）${keywords ? ` · 关键词：${keywords}` : ""}`,
    url: "/",
  };
}

function absolute(path: string): string {
  const base = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "https://xianbaoju.com";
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
  const res = await guardedFetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
}

/**
 * ntfy 标题用 RFC 2047 encoded-word 传中文：
 * Node 22 的 fetch 会拒绝原始非 ASCII 头值（ByteString / char > 255），
 * 而 encodeURIComponent 会让 ntfy 端把中文显示成 %E4%B8%AD...。
 * base64 字符集天然是 ASCII 且不含 CRLF，不会引入头注入。
 */
export function encodeNtfyTitle(title: string): string {
  return `=?UTF-8?B?${Buffer.from(title, "utf8").toString("base64")}?=`;
}

async function sendNtfy(cfg: Config, p: PushPayload) {
  const topic = cfg.topic?.trim();
  if (!topic) throw new Error("缺少 ntfy topic");
  const server = (cfg.server || "https://ntfy.sh").replace(/\/$/, "");
  const res = await guardedFetch(`${server}/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      Title: encodeNtfyTitle(p.title),
      Tags: "moneybag",
      Click: absolute(p.url),
    },
    body: p.body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

async function postJson(url: string, body: unknown) {
  const res = await guardedFetch(url, {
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
      text: `### ${mdSafe(p.title)}\n\n${mdSafe(p.body)}\n\n[查看线报](${absolute(p.url)})`,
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
        { tag: "div", text: { tag: "lark_md", content: mdSafe(p.body) } },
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
    markdown: {
      content: `**${mdSafe(p.title)}**\n${mdSafe(p.body)}\n[查看线报](${absolute(p.url)})`,
    },
  });
}

async function sendWebpush(_cfg: Config, p: PushPayload, post?: FeedPost) {
  // 兼容两种部署口径：README/设置页只要求 NEXT_PUBLIC_VAPID_PUBLIC_KEY，
  // 服务端发送却只读 VAPID_PUBLIC_KEY 会让「后台显示就绪、实际推送全失败」。
  const publicKey = process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) throw new Error("未配置 VAPID 密钥");
  // 优先用运营方配置；否则退到本站 https 域名（web-push 要求 mailto: 或 https://），
  // 两者都没有时用中性本地值，绝不把 example.com 这类示例地址带进生产请求。
  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  const subject =
    process.env.VAPID_SUBJECT?.trim() ||
    (/^https:\/\//.test(site) ? site : "mailto:admin@localhost");
  webpush.setVapidDetails(subject, publicKey, privateKey);

  const subs = (await getPushSubscriptions()).filter(
    (sub) =>
      isAllowedPushSubscriptionEndpoint(sub.endpoint) &&
      isValidPushSubscriptionKeyMaterial(sub.p256dh, sub.auth)
  );
  if (!subs.length) throw new Error("没有已订阅的浏览器");

  // 一次取全量启用规则再按用户分组：逐台设备查库会把一次推送放大成 N 次查询。
  // 没有 post（测试通道）时不过滤，保持「点测试必须收到」的预期。
  const rulesByUser = new Map<number, PushRule[]>();
  if (post) {
    for (const rule of await getAllPushRulesCached()) {
      const list = rulesByUser.get(rule.user_id);
      if (list) list.push(rule);
      else rulesByUser.set(rule.user_id, [rule]);
    }
  }
  const target: PushTarget | null = post
    ? { title: post.title, channel_slug: post.channel_slug, price: post.price ?? null }
    : null;

  let attempted = 0;
  let ok = 0;
  let authFailed = 0;
  for (const sub of subs) {
    // 没有任何规则的老订阅者 shouldNotify 返回 true，升级前后行为一致
    if (target && !shouldNotify(rulesByUser.get(sub.user_id) ?? [], target)) continue;
    // 测试推送（post 为空）跳过用户级免打扰与合并，保住「点测试必达」
    const mergeWindowSec = post ? normalizeMergeWindow(sub.merge_window_sec) : 0;
    if (post) {
      if (isQuietHours(siteMinutesNow(), sub.quiet_start, sub.quiet_end)) continue;
      if (mergeWindowSec > 0) {
        // 发送前剔除过期项，避免进程级缓存无限增长
        prunePushMergeCache();
        const rec = mergeCache.get(sub.endpoint);
        if (
          rec &&
          Date.now() - rec.at <= mergeWindowSec * 1000 &&
          findRecentSimilarPush(
            { id: post?.id ?? 0, title: post.title, price: post.price ?? null },
            [{ id: 0, title: rec.title, price: rec.price }],
            mergeWindowSec
          )
        ) {
          continue;
        }
      }
    }
    attempted++;
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ ...p, url: absolute(p.url) }),
        { TTL: 3600, timeout: 10_000 }
      );
      ok++;
      if (post && mergeWindowSec > 0) {
        mergeCache.set(sub.endpoint, {
          at: Date.now(),
          title: post.title,
          price: post.price ?? null,
        });
      }
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        await run(`DELETE FROM push_subscriptions WHERE endpoint = ?`, [sub.endpoint]);
      } else {
        // 401/403 可能是 VAPID 密钥错配，不能删订阅；只记状态码或错误名，凭据绝不进日志
        if (status === 401 || status === 403) authFailed++;
        const name = (err as { name?: string }).name ?? "Error";
        const reason = typeof status === "number" ? `HTTP ${status}` : name;
        console.warn(`webpush 发送失败：${reason}`);
      }
    }
  }
  // 全部被规则过滤 = 正常静默，不是通道故障，不能记成失败
  if (!attempted) return;
  if (ok === 0 && attempted > 0) {
    if (authFailed > 0) {
      throw new Error("Web Push 鉴权失败（检查 VAPID 密钥或订阅是否过期）");
    }
    throw new Error("全部订阅已失效");
  }
}

/* ------------------------------- dispatch ------------------------------- */

export async function sendToChannel(channel: PushChannel, payload: PushPayload, post?: FeedPost) {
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
      return sendWebpush(cfg, payload, post);
    default:
      throw new Error(`未知通道类型：${channel.type}`);
  }
}

export function matchesPushChannel(channel: PushChannel, post: FeedPost): boolean {
  const cfg = parseConfig(channel);
  if (cfg.channelSlug && cfg.channelSlug !== post.channel_slug) return false;
  if (cfg.minPrice !== undefined && cfg.minPrice !== null && cfg.minPrice !== "") {
    const minPrice = Number(cfg.minPrice);
    // 非法值（NaN/Infinity）不能静默放过，按不匹配处理
    if (!Number.isFinite(minPrice)) return false;
    if (minPrice > (post.price ?? 0)) return false;
  }
  if (cfg.keywords) {
    const words = cfg.keywords.split(/[,，\s]+/).filter(Boolean);
    const title = post.title.toLowerCase();
    if (words.length && !words.some((w) => title.includes(w.toLowerCase()))) return false;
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
    if (!matchesPushChannel(channel, post)) continue;
    const policy = parseChannelPolicy(parseConfig(channel));
    if (isQuietHours(siteMinutesNow(), policy.quietStart, policy.quietEnd)) continue;
    if (policy.mergeWindowSec > 0) {
      const recent = await getRecentPushedPosts(
        channel.id,
        stampMinutesAgo(Math.ceil(policy.mergeWindowSec / 60))
      );
      if (
        findRecentSimilarPush(
          { id: post.id, title: post.title, price: post.price ?? null },
          recent,
          policy.mergeWindowSec
        )
      ) {
        continue;
      }
    }
    try {
      await sendToChannel(channel, payload, post);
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
    await sendToChannel(channel, buildPushTestPayload(channel));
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
