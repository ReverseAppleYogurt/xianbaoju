import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl, assertPublicUrlDeep } from "./ssrf.ts";
import { isUpstreamAffiliateUrl } from "./jd-union-pure.ts";

/* ---------------- 对外类型 ---------------- */

export type JdUnionConfig = {
  appKey: string;
  appSecret: string;
  pid: string;
  siteId: string;
  positionId: string;
  apiUrl: string;
  timeoutMs: number;
  maxRetries: number;
  qps: number;
  cacheTtlMs: number;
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

export type ConvertResult = {
  rawUrl: string;
  status: ConvertStatus;
  targetUrl?: string | undefined;
};

export type ParsedJdShortLink = {
  rawUrl: string;
  token: string | null;
  supported: boolean;
};

export type JdMaterialId = { type: "sku" | "activity"; materialId: string };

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
    timeoutMs: envInt("JD_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    maxRetries: envInt("JD_UNION_MAX_RETRIES", 1, 0, 3),
    qps: envInt("JD_UNION_QPS", 2, 1, 50),
    cacheTtlMs: envInt("JD_UNION_CACHE_TTL_MS", 300_000, 1_000, 86_400_000),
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

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

export function buildPromotionParams(
  config: JdUnionConfig,
  materialId: string,
  opts: { timestamp?: string | undefined; signer?: Signer | undefined } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    method: "jd.union.open.promotion.common.get",
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatTimestamp(Date.now()),
    format: "json",
    v: "2.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({
      promotionCodeReq: {
        pid: config.pid,
        siteId: config.siteId,
        positionId: config.positionId,
        materialId,
      },
    }),
  };
  const signer = opts.signer ?? signParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

export { isJdShortLink, isUpstreamAffiliateUrl, shouldProbe } from "./jd-union-pure.ts";

/* ---------------- 正文短链解析 ---------------- */

const MAX_CONTENT_CHARS = 20_000;
const MAX_LINKS = 8;
const PRICE_TAIL_RE = /^([A-Za-z0-9]{7})(\d{1,3}\.\d{1,2})$/;
const JD_SHORT_RE = /(?:https?:\/\/)?u\.jd\.com\/([A-Za-z0-9]{7,}(?:\.\d{1,2})?)/giu;
const CN3_SHORT_RE = /(?:https?:\/\/)?3\.cn\/[A-Za-z0-9._~-]+/giu;

/** 防「evil.com/u.jd.com/xxx」这类把 u.jd.com 当路径子串误判 */
function embeddedInOtherUrl(text: string, start: number): boolean {
  if (start <= 0) return false;
  return /[A-Za-z0-9._~%\-/@]/.test(text.charAt(start - 1));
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

  candidates.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: ParsedJdShortLink[] = [];
  for (const candidate of candidates) {
    if (out.length >= MAX_LINKS) break;
    if (seen.has(candidate.hit.rawUrl)) continue;
    seen.add(candidate.hit.rawUrl);
    out.push(candidate.hit);
  }
  return out;
}

/* ---------------- 落地页 ID 提取 / utm 剔除 ---------------- */

/** 剔除全部 utm_* / jingfen 参数与 fragment，转链输入永不对外 */
export function stripTrackingParams(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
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
      lower === "pid"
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

function parseClickUrl(text: string): string | null {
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

/** 只校验不改值：https + 无 userinfo + isAllowedUrl(url, []) + 无上游归因残留 */
function validateTargetUrl(
  raw: string,
  isAllowed: (url: string, extraHosts?: string[]) => boolean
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
  if (isUpstreamAffiliateUrl(raw)) return null;
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === "utm_campaign") return null;
  }
  if (url.searchParams.getAll("utm_medium").some((v) => v.toLowerCase() === "jingfen")) return null;
  return raw;
}

/* ---------------- 可注入客户端 ---------------- */

const NOOP_TRANSPORT: Transport = async () => ({ status: 0, text: "" });
const NOOP_RESOLVE: ResolveShortLink = async () => null;

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function backoff(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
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
};

async function requestPromotion(args: RequestArgs): Promise<string | null> {
  const { config, materialId, transport, signer, assertPublic, isAllowed, limit, nowFn } = args;
  try {
    if (!limit("jdunion", config.qps, 1_000).ok) return null;
    await assertPublic(config.apiUrl);

    const params = buildPromotionParams(config, materialId, {
      timestamp: formatTimestamp(nowFn()),
      signer,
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
      return validateTargetUrl(clickUrl, isAllowed);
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

  try {
    const resolved = await resolve(rawUrl, AbortSignal.timeout(config.timeoutMs));
    if (!resolved?.finalUrl) return { rawUrl, status: "unresolved" };

    // 注入的 resolver 返回的 finalUrl 必须先过严格白名单
    if (!isAllowed(resolved.finalUrl, [])) return { rawUrl, status: "failed" };

    const material = extractJdMaterialId(resolved.finalUrl);
    if (!material) return { rawUrl, status: "failed" };
    // 构造转链输入时剔除所有 utm_* 参数（extractJdMaterialId 已做，这里再兜底一次）
    const materialId = stripTrackingParams(material.materialId);
    if (isUpstreamAffiliateUrl(materialId)) return { rawUrl, status: "failed" };

    const cacheKey = `jdunion:${sha256(`${materialId}|${config.pid}`)}`;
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
