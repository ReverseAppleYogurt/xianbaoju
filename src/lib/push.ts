import { createHmac } from "node:crypto";
import webpush from "web-push";
import { run } from "./db";
import { stampSecondsAgo } from "./format";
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

/** Web Push 一次分发的结构化结果：全部静默跳过/部分成功不抛错，由 dispatchPost 按此记账 */
export type WebpushResult = {
  total: number;
  attempted: number;
  skipped: number;
  delivered: number;
  failed: number;
};

/**
 * 推送通道的「可分类错误」：fatal=true 时 bumpPushFail 会自动停用通道（如 401/403/404、厂商致命码），
 * fatal=false 的临时故障只累增 fail_count。非本类错误由 isFatalPushError 的兼容回落兜底。
 */
export class PushChannelError extends Error {
  fatal: boolean;
  status?: number;
  constructor(message: string, opts: { fatal: boolean; status?: number }) {
    super(message);
    this.name = "PushChannelError";
    this.fatal = opts.fatal;
    if (opts.status !== undefined) this.status = opts.status;
  }
}

/** 401/403/404 与厂商致命码视为致命；其余（429、5xx、超时、网络错误）非致命，避免误停用通道 */
export function isFatalPushError(err: unknown): boolean {
  if (err instanceof PushChannelError) return err.fatal;
  const message = (err as Error | null | undefined)?.message ?? "";
  return /HTTP (401|403|404)\b|\b(401|403|404)\b/.test(String(message));
}

/** 各厂商群机器人「返回 200 但业务失败」的致命码：签名/令牌/机器人不可用，重试无意义 */
const FATAL_VENDOR_CODES: Record<string, Set<number>> = {
  dingtalk: new Set([310000, 300001, 40001, 40014, 42001]),
  feishu: new Set([19021, 19024, 99991663, 99991664]),
  wecom: new Set([93000, 40001, 40014, 42001]),
};

/**
 * 解析群机器人响应体里的业务错误码：
 * 钉钉/企微读 errcode，飞书读 code（缺失时回落 StatusCode）；code===0 或非 JSON/无字段返回 null。
 */
export function findVendorError(
  type: string,
  bodyText: string
): { code: number; message: string; fatal: boolean } | null {
  const fatalCodes = FATAL_VENDOR_CODES[type];
  if (!fatalCodes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  let code: number | undefined;
  if (type === "feishu") {
    if (typeof body.code === "number") code = body.code;
    else if (typeof body.StatusCode === "number") code = body.StatusCode;
  } else if (typeof body.errcode === "number") {
    code = body.errcode;
  }
  if (code === undefined || code === 0) return null;
  const message =
    [body.errmsg, body.msg, body.StatusMessage, body.message].find(
      (value): value is string => typeof value === "string"
    ) ?? "";
  return { code, message, fatal: fatalCodes.has(code) };
}

/**
 * 钉钉群机器人加签：timestamp 为毫秒，sign = base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`))。
 * 写入 URL 的 query（URLSearchParams 自动做 percent-encode）；secret 空白/缺省原样返回 webhook。
 */
export function signDingtalkUrl(webhook: string, secret: string, nowMs = Date.now()): string {
  if (!(secret ?? "").trim()) return webhook;
  let url: URL;
  try {
    url = new URL(webhook);
  } catch {
    throw new PushChannelError("钉钉 webhook 地址不合法", { fatal: true });
  }
  const timestamp = String(nowMs);
  const sign = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
  url.searchParams.set("timestamp", timestamp);
  url.searchParams.set("sign", sign);
  return url.toString();
}

/**
 * 飞书自定义机器人加签：timestamp 为秒，以 `${timestampSec}\n${secret}` 为 HMAC 密钥、
 * 对空字符串求 HMAC-SHA256，再 base64 编码作为 sign（飞书官方协议，与钉钉公式相反），
 * 两者放在请求体顶层；secret 空白返回 null（不加签）。
 */
export function signFeishuBody(
  secret: string,
  nowMs = Date.now()
): { timestamp: string; sign: string } | null {
  if (!(secret ?? "").trim()) return null;
  const timestamp = String(Math.floor(nowMs / 1000));
  const sign = createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
  return { timestamp, sign };
}

/** webpush 结构化结果 delivered===0 表示本次全部静默跳过（或无可发订阅），dispatchPost 不记 sent */
export function isSilentSkipResult(result: unknown): boolean {
  return !!result && typeof result === "object" && (result as WebpushResult).delivered === 0;
}

/** Config 类型是 Record<string, string>，atAll 可能是布尔或字符串，统一按 unknown 安全判断 */
function isAtAllConfig(cfg: Config): boolean {
  const value: unknown = (cfg as Record<string, unknown>).atAll;
  return value === true || value === "true" || value === "1";
}

/**
 * markdown 渠道（钉钉/企微/飞书 lark_md）不能直接拼用户可控文本，否则可注入链接/图片。
 * 下划线 `_` 刻意不转义：`100_元` 一旦被转义会破坏群机器人「自定义关键词」校验。
 */
export function mdSafePushText(text: string): string {
  return String(text ?? "").replace(/([\\`*{}[\]()#|<>~])/g, "\\$1");
}

function mdSafe(text: string): string {
  return mdSafePushText(text);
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
  // 通道配置键的类型校验：与 type 无关一律生效，避免脏类型到分发时才炸（或在 matches 里抛错）
  if (config.keywords !== undefined && config.keywords !== "") {
    if (typeof config.keywords !== "string") throw new Error("keywords 必须是字符串");
  }
  if (
    config.channelSlug !== undefined &&
    config.channelSlug !== null &&
    config.channelSlug !== "" &&
    typeof config.channelSlug !== "string"
  ) {
    throw new Error("channelSlug 必须是字符串");
  }
  if (config.minPrice !== undefined && config.minPrice !== null && config.minPrice !== "") {
    const minPrice = Number(config.minPrice);
    if (!Number.isFinite(minPrice) || minPrice < 0) throw new Error("minPrice 必须是非负数字");
  }
  if (config.secret !== undefined && config.secret !== null && config.secret !== "") {
    if (typeof config.secret !== "string") throw new Error("secret 必须是字符串");
    // 空白 secret 视为未配置；非空只允许钉钉/飞书（企微不支持加签）
    if (config.secret.trim() && type !== "dingtalk" && type !== "feishu") {
      throw new Error("secret 仅支持钉钉/飞书加签");
    }
  }
  if (config.atAll !== undefined && config.atAll !== null) {
    const atAll: unknown = config.atAll;
    if (
      typeof atAll !== "boolean" &&
      atAll !== "true" &&
      atAll !== "false" &&
      atAll !== "1" &&
      atAll !== "0"
    ) {
      throw new Error("atAll 必须是布尔值");
    }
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
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  // 与 allowlist 的出站口径一致：只认 https、不带 userinfo、只走默认端口。
  // `https://u:p@fcm.googleapis.com/x` / `:8443` 这类地址入库后会被 web-push 当成
  // 另一台主机或另一条路径发请求，白名单只校验 hostname 时形同虚设。
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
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

/** guardedFetch 的超时包装：把 TimeoutError/AbortError 归一成非致命的中文错误，其余原样抛出 */
async function guardedChannelFetch(
  url: string,
  init: RequestInit,
  label: string
): Promise<Response> {
  try {
    return await guardedFetch(url, init);
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new PushChannelError(`${label} 请求超时（10s）`, { fatal: false });
    }
    throw err;
  }
}

async function sendBark(cfg: Config, p: PushPayload) {
  const key = cfg.key?.trim();
  if (!key) throw new Error("缺少 Bark KEY");
  const server = (cfg.server || "https://api.day.app").replace(/\/$/, "");
  const url = `${server}/${encodeURIComponent(key)}/${encodeURIComponent(p.title)}/${encodeURIComponent(
    p.body
  )}?url=${encodeURIComponent(absolute(p.url))}&group=zihaixb`;
  const res = await guardedChannelFetch(
    url,
    { method: "GET", signal: AbortSignal.timeout(10_000) },
    "Bark"
  );
  if (!res.ok) {
    const fatal = res.status === 401 || res.status === 403 || res.status === 404;
    throw new PushChannelError(`Bark HTTP ${res.status}`, { fatal, status: res.status });
  }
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
  const res = await guardedChannelFetch(
    `${server}/${encodeURIComponent(topic)}`,
    {
      method: "POST",
      headers: {
        Title: encodeNtfyTitle(p.title),
        Tags: "moneybag",
        Click: absolute(p.url),
      },
      body: p.body,
      signal: AbortSignal.timeout(10_000),
    },
    "ntfy"
  );
  if (!res.ok) {
    const fatal = res.status === 401 || res.status === 403 || res.status === 404;
    throw new PushChannelError(`ntfy HTTP ${res.status}`, { fatal, status: res.status });
  }
}

async function postJson(
  url: string,
  body: unknown,
  opts: { label: string; type?: "dingtalk" | "feishu" | "wecom" }
) {
  const res = await guardedChannelFetch(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    },
    opts.label
  );
  if (!res.ok) {
    const fatal = res.status === 401 || res.status === 403 || res.status === 404;
    throw new PushChannelError(`${opts.label} HTTP ${res.status}`, { fatal, status: res.status });
  }
  if (opts.type) {
    // 群机器人「HTTP 200 但业务失败」必须继续看响应体里的业务码，否则会把失败当成功记账
    const text = await res.text();
    const vendorError = findVendorError(opts.type, text);
    if (vendorError) {
      throw new PushChannelError(
        `${opts.label}返回错误 ${vendorError.code}：${vendorError.message || "未知错误"}`,
        { fatal: vendorError.fatal }
      );
    }
  }
}

async function sendDingtalk(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少钉钉 webhook");
  const webhook = signDingtalkUrl(cfg.webhook, cfg.secret?.trim() ?? "");
  const body: Record<string, unknown> = {
    msgtype: "markdown",
    markdown: {
      title: p.title,
      text: `### ${mdSafe(p.title)}\n\n${mdSafe(p.body)}\n\n[查看线报](${absolute(p.url)})`,
    },
  };
  if (isAtAllConfig(cfg)) body.at = { isAtAll: true };
  await postJson(webhook, body, { label: "钉钉", type: "dingtalk" });
}

async function sendFeishu(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少飞书 webhook");
  const sign = signFeishuBody(cfg.secret?.trim() ?? "");
  const elements: Array<Record<string, unknown>> = [];
  if (isAtAllConfig(cfg)) {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: '<at user_id="all">所有人</at>' },
    });
  }
  elements.push(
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
    }
  );
  const body: Record<string, unknown> = {
    msg_type: "interactive",
    card: {
      header: { title: { tag: "plain_text", content: p.title } },
      elements,
    },
  };
  if (sign) {
    body.timestamp = sign.timestamp;
    body.sign = sign.sign;
  }
  await postJson(cfg.webhook, body, { label: "飞书", type: "feishu" });
}

async function sendWecom(cfg: Config, p: PushPayload) {
  if (!cfg.webhook) throw new Error("缺少企微 webhook");
  // 企业微信仅支持 webhook key：不支持加签，也不支持 atAll @所有人
  await postJson(
    cfg.webhook,
    {
      msgtype: "markdown",
      markdown: {
        content: `**${mdSafe(p.title)}**\n${mdSafe(p.body)}\n[查看线报](${absolute(p.url)})`,
      },
    },
    { label: "企业微信", type: "wecom" }
  );
}

async function sendWebpush(_cfg: Config, p: PushPayload, post?: FeedPost): Promise<WebpushResult> {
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
  // 无订阅：正式分发视为静默跳过（结构化返回 0 投递，不记成功也不记失败）；
  // 测试通道（无 post）必须抛错，保住「点测试必达/报错」的预期。
  if (!subs.length) {
    if (post) return { total: 0, attempted: 0, skipped: 0, delivered: 0, failed: 0 };
    throw new Error("没有已订阅的浏览器");
  }

  // 一次取全量启用规则再按用户分组：逐台设备查库会把一次推送放大成 N 次查询。
  // 没有 post（测试通道）时不过滤，保持「点测试必达」的预期。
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

  const total = subs.length;
  let attempted = 0;
  let ok = 0;
  let authFailed = 0;
  // 失败原因计数（只记状态码/错误名，绝不记 endpoint 或密钥）；归并进最终错误摘要
  const reasons = new Map<string, number>();
  const addReason = (reason: string) => {
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  };
  for (const sub of subs) {
    // 没有任何规则的老订阅者 shouldNotify 返回 true，升级前后行为一致
    if (target && !shouldNotify(rulesByUser.get(sub.user_id) ?? [], target)) continue;
    // 测试推送（post 为空）跳过用户级免打扰与合并，保住「点测试必达」
    let mergeWindowSec = 0;
    if (post) {
      // 脏合并窗口回落 0，只影响本订阅的合并判断，不阻断其他订阅
      try {
        mergeWindowSec = normalizeMergeWindow(sub.merge_window_sec);
      } catch {
        mergeWindowSec = 0;
      }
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
      const name = (err as { name?: string }).name ?? "Error";
      addReason(typeof status === "number" ? `HTTP ${status}` : name);
      if (status === 404 || status === 410) {
        // 订阅确实失效才删除：按 endpoint+p256dh+auth 三元组精确匹配，避免删掉同 endpoint 的新订阅
        try {
          await run(
            `DELETE FROM push_subscriptions WHERE endpoint = ? AND p256dh = ? AND auth = ?`,
            [sub.endpoint, sub.p256dh, sub.auth]
          );
        } catch (delErr) {
          console.warn(
            `webpush 清理失效订阅失败：${(delErr as { name?: string }).name ?? "Error"}`
          );
        }
      } else {
        // 401/403 可能是 VAPID 密钥错配，不能删订阅；只记状态码或错误名，凭据绝不进日志
        if (status === 401 || status === 403) authFailed++;
        console.warn(`webpush 发送失败：${typeof status === "number" ? `HTTP ${status}` : name}`);
      }
    }
  }
  const failed = attempted - ok;
  const skipped = total - attempted;
  const summary =
    Array.from(reasons.entries())
      .map(([reason, count]) => `${reason}×${count}`)
      .join("、") || "全部订阅已失效";
  // 无订阅 / 全部静默跳过 / 部分成功都返回结构化结果，不抛错：交给 dispatchPost 按结果记账
  if (ok > 0 || attempted === 0) {
    return { total, attempted, skipped, delivered: ok, failed };
  }
  if (authFailed > 0) {
    throw new PushChannelError(`Web Push 鉴权失败（检查 VAPID 密钥）：${summary}`, {
      fatal: true,
    });
  }
  throw new PushChannelError(`Web Push 发送失败（${summary}）`, { fatal: false });
}

/* ------------------------------- dispatch ------------------------------- */

export async function sendToChannel(
  channel: PushChannel,
  payload: PushPayload,
  post?: FeedPost
): Promise<void | WebpushResult> {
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

/**
 * 通道级投递条件：绝不抛错（脏配置一律按不命中处理），口径与 push-rules 对齐：
 * 关键词命中标题、频道精确匹配、最低价要求「有价格且不低于门槛」（无价格帖不命中，minPrice:0 同）。
 */
export function matchesPushChannel(channel: PushChannel, post: FeedPost): boolean {
  const cfg = parseConfig(channel) as Record<string, unknown>;
  if (cfg.channelSlug !== undefined && cfg.channelSlug !== null && cfg.channelSlug !== "") {
    if (typeof cfg.channelSlug !== "string") return false;
    if (cfg.channelSlug !== post.channel_slug) return false;
  }
  if (cfg.minPrice !== undefined && cfg.minPrice !== null && cfg.minPrice !== "") {
    const minPrice = Number(cfg.minPrice);
    // 非法值（NaN/Infinity/负数）不能静默放过，按不匹配处理
    if (!Number.isFinite(minPrice) || minPrice < 0) return false;
    if (post.price === null || post.price === undefined) return false;
    if (post.price < minPrice) return false;
  }
  if (cfg.keywords !== undefined && cfg.keywords !== null && cfg.keywords !== "") {
    if (typeof cfg.keywords !== "string") return false;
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

  // 单通道发送任务的记账载体：sendToChannel 抛错时记入 error（不中断其余通道）
  type ChannelSendOutcome = { ms: number; result?: WebpushResult | void; error?: unknown };
  const tasks: { channel: PushChannel; promise: Promise<ChannelSendOutcome> }[] = [];

  for (const channel of channels) {
    if (!matchesPushChannel(channel, post)) continue;
    // 策略配置脏到解析抛错时只让本通道记一次失败，不阻断其余通道
    let policy: ReturnType<typeof parseChannelPolicy>;
    try {
      policy = parseChannelPolicy(parseConfig(channel));
    } catch (policyErr) {
      failed++;
      const message = (policyErr as Error).message;
      try {
        await logPush({
          channelId: channel.id,
          postId: post.id,
          type: channel.type,
          status: "error",
          detail: message,
        });
      } catch (logErr) {
        console.warn(`push log 写入失败：${(logErr as Error).message}`);
      }
      try {
        await bumpPushFail(channel.id, true);
      } catch (bumpErr) {
        console.warn(`push 失败计数写入失败：${(bumpErr as Error).message}`);
      }
      continue;
    }
    if (isQuietHours(siteMinutesNow(), policy.quietStart, policy.quietEnd)) continue;
    if (policy.mergeWindowSec > 0) {
      // 按秒精确回退：原先 Math.ceil(sec/60) 分钟会把窗口多放大最多 59 秒
      const recent = await getRecentPushedPosts(channel.id, stampSecondsAgo(policy.mergeWindowSec));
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
    // 立即启动发送（不 await）：全部通道并行出网；本通道的判定顺序与串行版一致，
    // 单通道抛错由 sendChannel 收敛成记账结果，不会阻断其余通道。
    tasks.push({ channel, promise: sendChannel(channel) });
  }

  /** 单通道发送的记账载体：ms 为 sendToChannel 真实耗时，随 ok/error 日志写入 push_channel_ms */
  async function sendChannel(channel: PushChannel): Promise<ChannelSendOutcome> {
    const startedAt = Date.now();
    try {
      const result = await sendToChannel(channel, payload, post);
      return { ms: Date.now() - startedAt, result };
    } catch (error) {
      // 失败也要带回耗时：错误日志同样记 push_channel_ms，且不把异常抛回阻断其余通道
      return { ms: Date.now() - startedAt, error };
    }
  }

  const outcomes = await Promise.allSettled(tasks.map((task) => task.promise));
  for (let i = 0; i < tasks.length; i++) {
    const { channel } = tasks[i];
    const outcome = outcomes[i];
    if (outcome.status === "rejected") {
      // sendChannel 已兜底吞错，这里只为未来回归留保险：按失败通道记账，不中断其余通道
      failed++;
      const err = outcome.reason;
      const message = (err as Error).message;
      try {
        await logPush({
          channelId: channel.id,
          postId: post.id,
          type: channel.type,
          status: "error",
          detail: message,
        });
      } catch (logErr) {
        console.warn(`push log 写入失败：${(logErr as Error).message}`);
      }
      try {
        await bumpPushFail(channel.id, isFatalPushError(err));
      } catch (bumpErr) {
        console.warn(`push 失败计数写入失败：${(bumpErr as Error).message}`);
      }
      continue;
    }
    const { ms, result, error } = outcome.value;
    if (error) {
      failed++;
      const err = error;
      const message = (err as Error).message;
      try {
        await logPush({
          channelId: channel.id,
          postId: post.id,
          type: channel.type,
          status: "error",
          detail: JSON.stringify({ message, push_channel_ms: ms }),
        });
      } catch (logErr) {
        console.warn(`push log 写入失败：${(logErr as Error).message}`);
      }
      try {
        await bumpPushFail(channel.id, isFatalPushError(err));
      } catch (bumpErr) {
        console.warn(`push 失败计数写入失败：${(bumpErr as Error).message}`);
      }
      continue;
    }
    if (isSilentSkipResult(result)) continue; // 全部静默跳过：不记 sent、不写 ok 日志
    // Web Push 结构化结果（delivered>0 才走到这里）：部分失败也要可观测，并把明细并入 ok 日志
    const webpushResult =
      typeof result === "object" && result !== null ? (result as WebpushResult) : null;
    if (webpushResult && webpushResult.failed > 0) {
      console.warn(
        JSON.stringify({
          event: "webpush_partial_failure",
          delivered: webpushResult.delivered,
          failed: webpushResult.failed,
          attempted: webpushResult.attempted,
          skipped: webpushResult.skipped,
        })
      );
    }
    sent++;
    try {
      await logPush({
        channelId: channel.id,
        postId: post.id,
        type: channel.type,
        status: "ok",
        // 计数字段前置：logPush 会截断到 300 字符，关键统计不能被标题挤掉；
        // 外通道（void 结果）detail 结构保持不变
        detail: JSON.stringify(
          webpushResult
            ? {
                delivered: webpushResult.delivered,
                attempted: webpushResult.attempted,
                failed: webpushResult.failed,
                skipped: webpushResult.skipped,
                title: payload.title,
                push_channel_ms: ms,
              }
            : { title: payload.title, push_channel_ms: ms }
        ),
      });
    } catch (logErr) {
      // 日志写入失败不得把已送达的通道反向计成失败
      console.warn(`push log 写入失败：${(logErr as Error).message}`);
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
