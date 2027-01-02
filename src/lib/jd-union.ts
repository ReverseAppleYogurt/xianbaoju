import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl, assertPublicUrlDeep } from "./ssrf.ts";
import {
  canPromoteInScene,
  isJingfenDetailUrl,
  isUpstreamAffiliateUrl,
  stripShopMention,
} from "./jd-union-pure.ts";
import { isJdLandingPage } from "./shortlink.ts";

/* ---------------- 对外类型 ---------------- */

export type JdUnionConfig = {
  appKey: string;
  appSecret: string;
  pid: string;
  siteId: string;
  positionId: string;
  apiUrl: string;
  /** 京东 2024-12 起必填：1=联盟商品 ID/链接（默认），2=主站 SKU（需单独申请权限）。 */
  sceneId: string;
  timeoutMs: number;
  maxRetries: number;
  qps: number;
  cacheTtlMs: number;
  /**
   * 是否接受联盟接口返回的「自有短链」（clickURL 常见形态就是 https://u.jd.com/xxxx）。
   * 这些链接由我们签名请求生成，归因是我们自己的；但 URL 形态与上游残留短链一致，
   * 所以必须靠 post_links.provider 标记区分，开启后 /go 只对 provider 非空的行放行。
   * readJdUnionConfig() 默认给 true（JD_UNION_ACCEPT_SHORT_LINK=0 可关）；
   * 手工构造的 config 不写该字段时按 false，既有「一律拒绝上游短链」用例因此保持原本语义。
   */
  acceptOwnShortLink?: boolean;
};

export type TransportRequest = {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
};

export type TransportResponse = { status: number; text: string };

export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

export type Signer = (params: Record<string, string>, secret: string) => string;

export type ResolveShortLink = (
  rawUrl: string,
  signal: AbortSignal
) => Promise<{ finalUrl: string } | null>;

export type ConvertStatus = "disabled" | "unresolved" | "converted" | "failed";

/**
 * 未转链的可观测原因：
 * - `scene2_required`：主站数字 SKU 需要 sceneId=2 权限，当前 sceneId=1 下不发网关、不写缓存。
 */
export type ConvertSkipReason = "scene2_required";

export type ConvertResult = {
  rawUrl: string;
  status: ConvertStatus;
  targetUrl?: string | undefined;
  reason?: ConvertSkipReason | undefined;
};

export type ParsedJdShortLink = {
  rawUrl: string;
  token: string | null;
  supported: boolean;
};

export type JdMaterialId = { type: "sku" | "activity" | "jingfen"; materialId: string };

export type Deps = {
  config?: JdUnionConfig | null | undefined;
  transport?: Transport | undefined;
  signer?: Signer | undefined;
  resolveShortLink?: ResolveShortLink | undefined;
  now?: (() => number) | undefined;
  isAllowed?: ((url: string, extraHosts?: string[]) => boolean) | undefined;
  cached?: typeof cached | undefined;
  rateLimit?: typeof rateLimit | undefined;
  assertPublic?: ((url: string) => Promise<void>) | undefined;
  /**
   * 归因位：写进 promotionCodeReq.subUnionId，京东联盟后台可据此把订单归到某条帖子。
   * 约定格式 `post_<id>`；不传则不下发该字段（兼容未升级的老调用方）。
   */
  subUnionId?: string | undefined;
};

/* ---------------- 配置（只在服务端 process.env 读） ---------------- */

function env(name: string): string {
  const value = process.env[name];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * 只有 JD_UNION_ENABLED === "1" 且 6 个必填项全非空时返回 Config，否则 null。
 * null 表示「禁用」：调用方立即返回 disabled，零 fetch、零解析、零 DB 写入。
 */
export function readJdUnionConfig(): JdUnionConfig | null {
  if (env("JD_UNION_ENABLED") !== "1") return null;
  const appKey = env("JD_UNION_APP_KEY");
  const appSecret = env("JD_UNION_APP_SECRET");
  const pid = env("JD_UNION_PID");
  const siteId = env("JD_UNION_SITE_ID");
  const positionId = env("JD_UNION_POSITION_ID");
  const apiUrl = env("JD_UNION_API_URL");
  const rawSceneId = env("JD_UNION_SCENE_ID");
  const sceneId = rawSceneId === "2" ? "2" : "1";
  if (!appKey || !appSecret || !pid || !siteId || !positionId || !apiUrl) return null;
  try {
    const url = new URL(apiUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    // 字符串层 SSRF 校验，零网络请求
    assertPublicUrl(apiUrl);
  } catch {
    return null;
  }
  return {
    appKey,
    appSecret,
    pid,
    siteId,
    positionId,
    apiUrl,
    sceneId,
    timeoutMs: envInt("JD_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    maxRetries: envInt("JD_UNION_MAX_RETRIES", 1, 0, 3),
    // 本机令牌桶上限，不是京东官方配额：2 qps 在批量回填/多帖并发时会把
    // 「本机限流」误记成 failed（实测 100 帖 dry-run 掉 93 条）。实测 50 qps 网关仍稳定返回 200，
    // 默认放到 10 并配合 requestPromotion 的等槽重试；需要更保守可用 JD_UNION_QPS 覆盖。
    qps: envInt("JD_UNION_QPS", 10, 1, 50),
    cacheTtlMs: envInt("JD_UNION_CACHE_TTL_MS", 300_000, 1_000, 86_400_000),
    // 默认接受（联盟接口返回的短链就是我们自己的收益）；设 JD_UNION_ACCEPT_SHORT_LINK=0 可关掉
    acceptOwnShortLink: env("JD_UNION_ACCEPT_SHORT_LINK") !== "0",
  };
}

/** 部署方按需注入：在字符串校验之外再做 DNS 解析复查（方案 §4） */
export function deepAssertPublic(url: string): Promise<void> {
  return assertPublicUrlDeep(url);
}

/** 默认实现：字符串层校验，零网络请求 */
async function defaultAssertPublic(url: string): Promise<void> {
  // 生产路径做 DNS 复查，避免仅靠字符串校验被 DNS rebinding 绕过
  await assertPublicUrlDeep(url);
}

/* ---------------- 签名与请求参数 ---------------- */

/** 参数按 key 字典序拼 k+v，前后包 secret，MD5 大写 */
export function signParams(params: Record<string, string>, secret: string): string {
  const keys = Object.keys(params).sort();
  let raw = secret;
  for (const key of keys) raw += `${key}${params[key] ?? ""}`;
  raw += secret;
  return crypto.createHash("md5").update(raw, "utf8").digest("hex").toUpperCase();
}

/**
 * 京东网关要求 timestamp 为北京时间 `yyyy-MM-dd HH:mm:ss`。
 * 显式按 UTC+8 计算，不依赖宿主时区：生产容器默认 TZ=UTC，
 * 直接 toISOString() 会差 8 小时，被网关判成 timestamp 非法/签名不匹配。
 * 导出供 scripts/affiliate-report.mjs 等对账脚本复用同一口径。
 */
export function formatJdTimestamp(ms: number): string {
  return new Date(ms + 8 * 3_600_000).toISOString().replace("T", " ").slice(0, 19);
}

export function buildPromotionParams(
  config: JdUnionConfig,
  materialId: string,
  opts: {
    timestamp?: string | undefined;
    signer?: Signer | undefined;
    subUnionId?: string | undefined;
  } = {}
): Record<string, string> {
  const promotionCodeReq: Record<string, string | number> = {
    siteId: config.siteId,
    positionId: config.positionId,
    // 京东 2024-12 起强制必填；1=联盟商品 ID/链接，2=主站 SKU（需权限）
    sceneId: Number(config.sceneId),
    materialId,
  };
  // 京东规则：pid 与 subUnionId 互斥（实测业务码 2001214）。
  // 带归因位时用 siteId+positionId+subUnionId；无归因位时才下发 pid。
  if (opts.subUnionId) promotionCodeReq.subUnionId = opts.subUnionId;
  else promotionCodeReq.pid = config.pid;
  const unsigned: Record<string, string> = {
    method: "jd.union.open.promotion.common.get",
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatJdTimestamp(Date.now()),
    format: "json",
    // 京东联盟必须 v=1.0：实测 v=2.0 下全部 jd.union.open.* 返回 code=15「不存在的方法名」
    v: "1.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({ promotionCodeReq }),
  };
  const signer = opts.signer ?? signParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

export {
  canPromoteInScene,
  isJdShortLink,
  isUpstreamAffiliateUrl,
  shouldProbe,
} from "./jd-union-pure.ts";

/* ---------------- 正文短链解析 ---------------- */

const MAX_CONTENT_CHARS = 20_000;
// affiliate.ts 反向依赖本模块，不能反向 import；tests/affiliate.test.ts 锁定与 AFFILIATE_MAX_LINKS 同值。
const MAX_LINKS = 8;
const PRICE_TAIL_RE = /^([A-Za-z0-9]{7})(\d{1,3}\.\d{1,2})$/;
const JD_SHORT_RE = /(?:https?:\/\/)?u\.jd\.com\/([A-Za-z0-9]{7,}(?:\.\d{1,2})?)/giu;
const CN3_SHORT_RE = /(?:https?:\/\/)?3\.cn\/[A-Za-z0-9._~-]+/giu;
/**
 * 正文里的京东商品/活动直链（不少源直接贴 item.jd.com/xxx.html，从来不是短链）。
 * 字符类额外排除汉字与全角字符：微博正文常写成「…/100012043978.html今天10点开抢」，
 * 不排除会把「今天10点开抢」吞进 URL，随后 extractJdMaterialId 的 .html 尾锚失配，
 * 整条链接既选不上也转不了链。
 */
const JD_DIRECT_RE =
  /https?:\/\/(?:item|pro)(?:\.m)?\.jd\.com\/[^\s"'<>()（）【】「」『』，。！？、；：\u201c\u201d\u2018\u2019\u4e00-\u9fff]*/giu;
/**
 * 京粉联盟商品链接：sceneId=1 可直接转链的唯一形态。
 * detail 段与 isJingfenDetailUrl() 同形状：数字 6–20 位或 base64url 风格加密 ID；
 * 不认 /item/abc 或任何 utm_medium=jingfen 残留。
 */
const JD_JINGFEN_RE =
  /https?:\/\/jingfen(?:\.m)?\.jd\.com\/detail\/(?:\d{6,20}|[A-Za-z0-9_]{40,80})\.html(?:[/?][^\s"'<>()（）【】「」『』，。！？、；：\u201c\u201d\u2018\u2019\u4e00-\u9fff]*)?/giu;

/**
 * 防「evil.com/u.jd.com/xxx」「evil.com/x?u=https://item.jd.com/1.html」这类
 * 把外链内层地址当成正文链接的误判（否则按钮会把用户送到攻击者指定的商品页）。
 */
function embeddedInOtherUrl(text: string, start: number): boolean {
  if (start <= 0) return false;
  if (/[A-Za-z0-9._~%\-/@]/.test(text.charAt(start - 1))) return true;
  // 紧邻的前文本身就是一个未结束的 URL（同一段里没有空白隔开）→ 当前命中在被嵌的那条里
  const head = text.slice(Math.max(0, start - 240), start);
  return /https?:\/\/[^\s]+$/.test(head);
}

export function parseJdShortLinks(content: string): ParsedJdShortLink[] {
  const text = typeof content === "string" ? content.slice(0, MAX_CONTENT_CHARS) : "";
  const candidates: { index: number; hit: ParsedJdShortLink }[] = [];

  for (const match of text.matchAll(JD_SHORT_RE)) {
    const index = match.index ?? 0;
    if (embeddedInOtherUrl(text, index)) continue;
    const captured = match[1] ?? "";
    let token = "";
    if (captured.length === 7) {
      token = captured;
    } else if (captured.length > 7) {
      // 只有「7 位 token + 纯数字价格尾巴」才裁掉尾巴；其余 8 位以上整条拒绝
      const tail = PRICE_TAIL_RE.exec(captured);
      const head = tail?.[1];
      if (head) token = head;
    }
    if (!token) continue;
    candidates.push({
      index,
      hit: { rawUrl: `https://u.jd.com/${token}`, token, supported: true },
    });
  }

  for (const match of text.matchAll(CN3_SHORT_RE)) {
    const index = match.index ?? 0;
    if (embeddedInOtherUrl(text, index)) continue;
    // 3.cn 不猜 token，只标记 unsupported
    const normalized = match[0].replace(/^https?:\/\//i, "").replace(/^3\.cn/i, "3.cn");
    candidates.push({
      index,
      hit: { rawUrl: `https://${normalized}`, token: null, supported: false },
    });
  }

  // 商品直链：不再依赖「必须先有短链」。
  // 之前只认 u.jd.com/3.cn，导致正文直接贴 item.jd.com/xxx.html 的帖子一直拿不到转链，
  // 而 safeLink 会把它当合法直达落库 → 有按钮、provider 为空、0 佣金。
  for (const match of text.matchAll(JD_DIRECT_RE)) {
    const index = match.index ?? 0;
    // 同 short 链：防止「https://evil.com/x?u=https://item.jd.com/1.html」里的内层链被当成正文链接
    if (embeddedInOtherUrl(text, index)) continue;
    // 仅解析输入层把 http 官方直链归一化为 https（正则已限定 item/pro(.m).jd.com），
    // 校验函数 extractJdMaterialId 仍保持 https-only；尾部 @昵称 先截再校验。
    const raw = stripShopMention(
      match[0].replace(/[.,;:]+$/, "").replace(/^http:\/\//i, "https://")
    );
    if (!extractJdMaterialId(raw)) continue;
    candidates.push({ index, hit: { rawUrl: raw, token: null, supported: true } });
  }

  // 京粉联盟商品链接：sceneId=1 可下发，但 detail 段仍限定数字 6–20 位或加密长 ID，
  // 既补上「联盟商品ID 入口」这个既有缺口，又不放开上游归因链。
  for (const match of text.matchAll(JD_JINGFEN_RE)) {
    const index = match.index ?? 0;
    if (embeddedInOtherUrl(text, index)) continue;
    // 同直链：只在解析输入层归一化 http→https，isJingfenDetailUrl 校验不变。
    const raw = stripShopMention(
      match[0].replace(/[.,;:]+$/, "").replace(/^http:\/\//i, "https://")
    );
    if (!isJingfenDetailUrl(raw)) continue;
    candidates.push({ index, hit: { rawUrl: raw, token: null, supported: true } });
  }

  candidates.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => {
    // 归一化判重：utm/spm 变体属于同一商品，不能占满 MAX_LINKS 挤掉后续可转链接
    const key = stripTrackingParams(candidate.hit.rawUrl);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 截断前先按「能否转链」分三层，选中后仍按正文顺序返回（保持 pickShopLink 与既有测试的顺序）：
  // - tier 0：可转优先——u.jd.com 短链（token 非空）、pro(.m).jd.com 活动页、jingfen(.m).jd.com detail；
  // - tier 1：item(.m).jd.com SKU 直链——sceneId=1 下会被 scene2_required 拦，但 sceneId=2 可转，保留；
  // - tier 2：supported:false（3.cn 等），天然不可结算，只在还有名额时补位。
  // 不能让不可转链或仅在 sceneId=2 可转的输入占满 MAX_LINKS 而饿死后面的活动页/京粉/短链。
  const tier0: typeof unique = [];
  const tier1: typeof unique = [];
  const tier2: typeof unique = [];
  for (const candidate of unique) {
    if (!candidate.hit.supported) tier2.push(candidate);
    else if (extractJdMaterialId(candidate.hit.rawUrl)?.type === "sku") tier1.push(candidate);
    else tier0.push(candidate);
  }
  const picked: typeof unique = [];
  let remaining = MAX_LINKS;
  for (const bucket of [tier0, tier1, tier2]) {
    if (remaining <= 0) break;
    const take = bucket.slice(0, remaining);
    picked.push(...take);
    remaining -= take.length;
  }
  picked.sort((a, b) => a.index - b.index);
  return picked.map((candidate) => candidate.hit);
}

/* ---------------- 落地页 ID 提取 / utm 剔除 ---------------- */

/** 剔除全部 utm_* / jingfen 参数与 fragment，转链输入永不对外 */
export function stripTrackingParams(raw: string): string {
  // 尾部 `@昵称` 不是 URL 的一部分：先截掉再解析，归一化键才会与干净 URL 收敛到同一行
  const cleaned = stripShopMention(raw);
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    return raw;
  }
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("utm_") ||
      lower.startsWith("union_") ||
      lower === "jingfen" ||
      lower === "spm" ||
      lower === "sid" ||
      lower === "pid" ||
      // 上游短链落到商品页时附带的联盟归因参数：带进 materialId 只会污染缓存键
      lower === "rid" ||
      lower === "cu" ||
      lower === "ad_od"
    )
      url.searchParams.delete(key);
  }
  url.hash = "";
  return url.toString();
}

export function extractJdMaterialId(finalUrl: string): JdMaterialId | null {
  if (!isAllowedUrl(finalUrl, [])) return null;
  let url: URL;
  try {
    url = new URL(finalUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  // 京粉 detail/<数字或加密长ID>.html 是 sceneId=1 唯一可下发的京粉形态；
  // 其余 jingfen 域路径仍是上游归因残留，继续拒绝。
  if (isJingfenDetailUrl(finalUrl)) {
    return { type: "jingfen", materialId: stripTrackingParams(finalUrl) };
  }
  // 风控页 / 加密券页一律不猜 ID
  if (host === "jingfen.jd.com" || host.endsWith(".jingfen.jd.com")) return null;
  if (host === "cfe.m.jd.com" || host.endsWith(".cfe.m.jd.com")) return null;
  if (url.pathname.toLowerCase().includes("risk_handler")) return null;

  const sku = /\/(\d{6,20})\.html(?:\/|$)/i.exec(url.pathname);
  if (sku && /^item(?:\.m)?\.jd\.com$/.test(host)) {
    return { type: "sku", materialId: stripTrackingParams(finalUrl) };
  }
  const activity = /\/mall\/active\/[A-Za-z0-9_-]{6,64}\//i.exec(url.pathname);
  if (activity && /^pro(?:\.m)?\.jd\.com$/.test(host)) {
    return { type: "activity", materialId: stripTrackingParams(finalUrl) };
  }
  return null;
}

/* ---------------- 响应解析与目标 URL 白名单 ---------------- */

function findClickUrl(value: unknown, depth: number): string | null {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return findClickUrl(JSON.parse(trimmed) as unknown, depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findClickUrl(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const [key, val] of Object.entries(record)) {
    if (key.toLowerCase() === "clickurl" && typeof val === "string" && val) return val;
  }
  for (const val of Object.values(record)) {
    const hit = findClickUrl(val, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** 从网关响应里取 clickURL（含「result/data 是字符串化 JSON」的常见形态）；自检脚本也用它 */
export function parseClickUrl(text: string): string | null {
  if (!text) return null;
  try {
    const found = findClickUrl(JSON.parse(text) as unknown, 0);
    if (found) return found;
  } catch {
    /* 落到下面的兜底正则 */
  }
  const fallback = /\\?"clickURL\\?"\s*:\s*\\?"([^"\\]+)\\?"/i.exec(text);
  return fallback?.[1] ?? null;
}

/**
 * 只校验不改值：https + 无 userinfo + isAllowedUrl(url, []) + 无上游归因残留。
 * allowOwnShortLink=true 时放行 u.jd.com/3.cn 形态——那是联盟接口为我们生成的推广短链，
 * 不是上游残留；调用方（/go）靠 post_links.provider 再区分一次。
 */
function validateTargetUrl(
  raw: string,
  isAllowed: (url: string, extraHosts?: string[]) => boolean,
  allowOwnShortLink = false
): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  if (!isAllowed(raw, [])) return null;
  if (!allowOwnShortLink && isUpstreamAffiliateUrl(raw)) return null;
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === "utm_campaign") return null;
  }
  if (url.searchParams.getAll("utm_medium").some((v) => v.toLowerCase() === "jingfen")) return null;
  return raw;
}

/* ---------------- 可注入客户端 ---------------- */

const NOOP_TRANSPORT: Transport = async () => ({ status: 0, text: "" });
const NOOP_RESOLVE: ResolveShortLink = async () => null;

/**
 * 真实 transport：只有在显式注入时才生效（默认仍是 NOOP，保证单测与未启用路径零请求）。
 * manual redirect + 不发 cookie，错误由上层统一按 failed 处理。
 */
export function createFetchTransport(fetchImpl: typeof fetch = fetch): Transport {
  return async (req) => {
    try {
      const res = await fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: "manual",
        signal: req.signal,
      });
      const text = await res.text().catch(() => "");
      return { status: res.status, text };
    } catch {
      return { status: 0, text: "" };
    }
  };
}

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function backoff(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

const UNION_SLOT_POLL_MS = 40;
const UNION_SLOT_WAIT_CAP_MS = 1_000;
const defaultSlotSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 本机令牌桶有界轮询等槽（对齐 tb-union.waitTbUnionSlot）：轮询 rateLimit，
 * 不绕过限流、不提高 qps、不发网关请求；上限 min(1000ms, timeoutMs)，40ms 轮询，
 * qps<=0 立即失败。成功时已由 rateLimit 扣下该槽位，调用方随后直接发一次网关请求。
 */
export async function waitUnionSlot(
  limit: typeof rateLimit,
  bucket: string,
  config: { qps: number; timeoutMs: number },
  sleep: (ms: number) => Promise<void> = defaultSlotSleep,
  nowFn: () => number = Date.now
): Promise<boolean> {
  if (!Number.isFinite(config.qps) || config.qps <= 0) return false;
  const capMs = Math.min(UNION_SLOT_WAIT_CAP_MS, config.timeoutMs);
  const start = nowFn();
  for (;;) {
    if (limit(bucket, config.qps, 1_000).ok) return true;
    const elapsed = nowFn() - start;
    // 固定 40ms 轮询，最后一次轮询不得越过上限
    if (elapsed + UNION_SLOT_POLL_MS > capMs) return false;
    await sleep(UNION_SLOT_POLL_MS);
  }
}

type RequestArgs = {
  config: JdUnionConfig;
  materialId: string;
  transport: Transport;
  signer: Signer;
  assertPublic: (url: string) => Promise<void>;
  isAllowed: (url: string, extraHosts?: string[]) => boolean;
  limit: typeof rateLimit;
  nowFn: () => number;
  subUnionId?: string | undefined;
};

async function requestPromotion(args: RequestArgs): Promise<string | null> {
  const { config, materialId, transport, signer, assertPublic, isAllowed, limit, nowFn } = args;
  try {
    // 本地令牌桶满时有界轮询等槽（对齐 tb-union.waitTbUnionSlot）：上限 min(1000ms, timeoutMs)，
    // 40ms 轮询，不绕过 rateLimit、不提高 qps、不增加网关请求；避免批量回填把可转链记成 failed。
    if (!(await waitUnionSlot(limit, "jdunion", config))) return null;
    await assertPublic(config.apiUrl);

    const params = buildPromotionParams(config, materialId, {
      timestamp: formatJdTimestamp(nowFn()),
      signer,
      subUnionId: args.subUnionId,
    });
    const body = new URLSearchParams(params).toString();
    // 仅网络错误 / 5xx 重试，最多 1 次（200ms 退避）
    const attempts = Math.min(config.maxRetries, 1) + 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await backoff(200);
      let response: TransportResponse;
      try {
        response = await transport({
          url: config.apiUrl,
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
          body,
          signal: AbortSignal.timeout(config.timeoutMs),
        });
      } catch {
        continue;
      }
      if (response.status >= 500) continue;
      if (response.status !== 200) return null;
      const clickUrl = parseClickUrl(response.text);
      if (!clickUrl) return null;
      return validateTargetUrl(clickUrl, isAllowed, config.acceptOwnShortLink === true);
    }
    return null;
  } catch {
    return null;
  }
}

async function convertOne(
  hit: ParsedJdShortLink,
  config: JdUnionConfig,
  deps: Deps
): Promise<ConvertResult> {
  const rawUrl = hit.rawUrl;
  if (!hit.supported) return { rawUrl, status: "unresolved" };

  const isAllowed = deps.isAllowed ?? isAllowedUrl;
  const resolve = deps.resolveShortLink ?? NOOP_RESOLVE;
  const transport = deps.transport ?? NOOP_TRANSPORT;
  const cacheFn = deps.cached ?? cached;
  const limit = deps.rateLimit ?? rateLimit;
  const signer = deps.signer ?? signParams;
  const assertPublic = deps.assertPublic ?? defaultAssertPublic;
  const nowFn = deps.now ?? Date.now;
  const subUnionId = deps.subUnionId;

  try {
    // 2026-12-12：sceneId=1 下 u.jd.com 原链可直接作为联盟 materialId（只读探测 bizCode=200，
    // clickURL 为 union-click.jd.com）。先于 resolver 尝试原链直传；失败静默回退既有落地页路径。
    if (hit.token && config.sceneId === "1") {
      const rawMaterialId = stripTrackingParams(rawUrl);
      // 缓存键含原链 materialId + pid + sceneId + siteId/positionId + subUnionId，
      // 避免跨帖归因串链或不同推广位共用同一推广链接；raw| 前缀与落地页路径的 key 隔离。
      const rawCacheKey = `jdunion:${sha256(
        `raw|${rawMaterialId}|${config.pid}|${config.sceneId}|${config.siteId}|${config.positionId}|${subUnionId ?? ""}`
      )}`;
      try {
        const rawTarget = await cacheFn(rawCacheKey, config.cacheTtlMs, async () => {
          const promoted = await requestPromotion({
            config,
            materialId: rawMaterialId,
            transport,
            signer,
            assertPublic,
            isAllowed,
            limit,
            nowFn,
            subUnionId,
          });
          if (!promoted) throw new Error("jd-union raw promotion failed");
          return promoted;
        });
        if (rawTarget) return { rawUrl, status: "converted", targetUrl: rawTarget };
      } catch {
        // 原链直传失败：静默回退到落地页 → SKU/jingfen → canPromoteInScene 既有路径
      }
    }

    // 已经是最终商品/活动/京粉 detail 页时不再发 resolver 请求：
    // 既能少一跳，也避免把商品页继续跟到风控页。
    const directMaterial =
      isJdLandingPage(rawUrl) || isJingfenDetailUrl(rawUrl) ? extractJdMaterialId(rawUrl) : null;
    const resolved = directMaterial
      ? { finalUrl: rawUrl }
      : await resolve(rawUrl, AbortSignal.timeout(config.timeoutMs));
    if (!resolved?.finalUrl) return { rawUrl, status: "unresolved" };

    // 注入的 resolver 返回的 finalUrl 必须先过严格白名单
    if (!isAllowed(resolved.finalUrl, [])) return { rawUrl, status: "failed" };

    const material = directMaterial ?? extractJdMaterialId(resolved.finalUrl);
    if (!material) return { rawUrl, status: "failed" };
    // 权限边界前置：sceneId=1 下主站数字 SKU 网关必然 2001707（sceneId=2 未开通时是 2001706）。
    // 这里直接降级为 unresolved + reason，既不请求网关、也不写缓存，更不返回 targetUrl。
    if (!canPromoteInScene(config.sceneId, material.type)) {
      return { rawUrl, status: "unresolved", reason: "scene2_required" };
    }
    // 构造转链输入时剔除所有 utm_* 参数（extractJdMaterialId 已做，这里再兜底一次）
    const materialId = stripTrackingParams(material.materialId);
    if (isUpstreamAffiliateUrl(materialId) && !isJingfenDetailUrl(materialId)) {
      return { rawUrl, status: "failed" };
    }

    // 归因位与推广位必须进缓存 key：同商品不同帖子/不同 siteId/positionId 要拿到各自的推广链接
    const cacheKey = `jdunion:${sha256(
      `${materialId}|${config.pid}|${config.sceneId}|${config.siteId}|${config.positionId}|${subUnionId ?? ""}`
    )}`;
    // cached() 会把 null 也写进缓存；改成失败即抛错，让 cached 的 finally 不落盘
    const targetUrl = await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      const promoted = await requestPromotion({
        config,
        materialId,
        transport,
        signer,
        assertPublic,
        isAllowed,
        limit,
        nowFn,
        subUnionId,
      });
      if (!promoted) throw new Error("jd-union promotion failed");
      return promoted;
    });
    if (!targetUrl) return { rawUrl, status: "failed" };
    return { rawUrl, status: "converted", targetUrl };
  } catch {
    return { rawUrl, status: "failed" };
  }
}

/**
 * 返回数组：disabled / unresolved / converted / failed。
 * 默认 resolveShortLink 为 no-op → unresolved；无凭据立即 disabled（零 fetch、零解析、零 DB 写入）。
 */
export async function convertJdShortLinks(
  content: string,
  deps: Deps = {}
): Promise<ConvertResult[]> {
  try {
    const config = deps.config !== undefined ? deps.config : readJdUnionConfig();
    if (!config) return [{ rawUrl: "", status: "disabled" }];

    const hits = parseJdShortLinks(content);
    if (!hits.length) return [];

    const results: ConvertResult[] = [];
    for (const hit of hits) results.push(await convertOne(hit, config, deps));
    return results;
  } catch {
    return [{ rawUrl: "", status: "failed" }];
  }
}
