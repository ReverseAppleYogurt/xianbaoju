/**
 * 淘宝联盟（阿里妈妈 TOP 网关）转链。
 *
 * 为什么和京东/拼多多不一样：
 * 淘系的取链接口是按「权限包」发的，同一份代码在不同账号下能调的方法不同
 * （物料、单品、淘口令、擎天墙等各自独立授权），且需要 adzone_id（推广位）与可选的 session。
 * 因此这里**不猜方法名**：TB_UNION_METHOD 必填，接口返回什么错误就改环境变量，不改代码。
 * 本机没有淘宝联盟凭据，此实现**未与真实网关联调**，只保证签名、参数拼装、响应取值与白名单校验是对的。
 *
 * 安全边界同 jd-union.ts：未启用零请求；网关必须 https 且过 SSRF 校验；
 * 返回链接必须过 isAllowedUrl 且无上游归因才可能落库。
 */
import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl } from "./ssrf.ts";
import { isUpstreamAffiliateUrl, stripShopMention } from "./jd-union-pure.ts";
import type { ConvertResult, Transport } from "./jd-union.ts";

export type TbUnionConfig = {
  appKey: string;
  appSecret: string;
  adzoneId: string;
  session: string;
  apiUrl: string;
  method: string;
  itemParam: string;
  itemValue: "url" | "id";
  timeoutMs: number;
  qps: number;
  cacheTtlMs: number;
};

export type TbDeps = {
  config?: TbUnionConfig | null | undefined;
  transport?: Transport | undefined;
  resolveShortLink?:
    ((url: string, signal: AbortSignal) => Promise<{ finalUrl: string } | null>) | undefined;
  now?: (() => number) | undefined;
  isAllowed?: ((url: string, extraHosts?: string[]) => boolean) | undefined;
  cached?: typeof cached | undefined;
  rateLimit?: typeof rateLimit | undefined;
  subUnionId?: string | undefined;
};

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
 * TB_UNION_METHOD 必填：不同权限包能调的方法不同，猜一个默认值只会在运行时 400。
 * 缺 method 时整体视为未配置（零请求）。
 */
export function readTbUnionConfig(): TbUnionConfig | null {
  if (env("TB_UNION_ENABLED") !== "1") return null;
  const appKey = env("TB_UNION_APP_KEY");
  const appSecret = env("TB_UNION_APP_SECRET");
  const adzoneId = env("TB_UNION_ADZONE_ID");
  const method = env("TB_UNION_METHOD");
  const apiUrl = env("TB_UNION_API_URL") || "https://eco.taobao.com/router/rest";
  if (!appKey || !appSecret || !adzoneId || !method) return null;
  try {
    const url = new URL(apiUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    assertPublicUrl(apiUrl);
  } catch {
    return null;
  }
  const itemValue = env("TB_UNION_ITEM_VALUE").toLowerCase() === "id" ? "id" : "url";
  return {
    appKey,
    appSecret,
    adzoneId,
    session: env("TB_UNION_SESSION"),
    apiUrl,
    method,
    itemParam: env("TB_UNION_ITEM_PARAM") || "item_url",
    itemValue,
    timeoutMs: envInt("TB_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    qps: envInt("TB_UNION_QPS", 2, 1, 50),
    cacheTtlMs: envInt("TB_UNION_CACHE_TTL_MS", 600_000, 1_000, 86_400_000),
  };
}

/** TOP 签名：MD5(secret + 字典序 k+v + secret) 大写；sign 本身不参与 */
export function signTopParams(params: Record<string, string>, secret: string): string {
  let raw = secret;
  for (const key of Object.keys(params).sort()) {
    if (key === "sign") continue;
    raw += `${key}${params[key] ?? ""}`;
  }
  raw += secret;
  return crypto.createHash("md5").update(raw, "utf8").digest("hex").toUpperCase();
}

/** TOP 网关时间戳固定按 UTC+8 输出，与本机时区无关 */
export function formatTopTimestamp(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}

export function buildTbParams(
  config: TbUnionConfig,
  itemValue: string,
  opts: {
    timestamp?: string | undefined;
    signer?: ((p: Record<string, string>, s: string) => string) | undefined;
    subUnionId?: string | undefined;
  } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    method: config.method,
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatTopTimestamp(Date.now()),
    format: "json",
    v: "2.0",
    sign_method: "md5",
    adzone_id: config.adzoneId,
    [config.itemParam]: itemValue,
  };
  if (config.session) unsigned.session = config.session;
  // 归因位必须在签名之前进参数表，否则 sign 校验不过
  if (opts.subUnionId) unsigned.relation_id = opts.subUnionId;
  const signer = opts.signer ?? signTopParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

/* ---------------- 正文链接解析 ---------------- */

const MAX_CONTENT_CHARS = 20_000;
// affiliate.ts 反向依赖本模块，不能反向 import；tests/affiliate.test.ts 锁定与 AFFILIATE_MAX_LINKS 同值。
const MAX_LINKS = 8;
const TB_URL_RE =
  /https?:\/\/(?:[A-Za-z0-9-]+\.)*(?:taobao\.com|tmall\.com|tmall\.hk|tb\.cn)\/[^\s"'<>，。！？、（）()【】]*/giu;
const ITEM_ID_RE = /[?&](?:id|itemId|item_id)=(\d{6,})/;

export type TbLink = { rawUrl: string; itemId: string | null };

export function parseTbLinks(content: string): TbLink[] {
  const text = typeof content === "string" ? content.slice(0, MAX_CONTENT_CHARS) : "";
  const out: TbLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(TB_URL_RE)) {
    if (out.length >= MAX_LINKS) break;
    const raw = stripShopMention(match[0].replace(/[.,;:]+$/, ""));
    if (seen.has(raw)) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.username || url.password) continue;
    seen.add(raw);
    out.push({ rawUrl: raw, itemId: ITEM_ID_RE.exec(raw)?.[1] ?? null });
  }
  return out;
}

/* ---------------- 响应解析 ---------------- */

function findUrlByKeys(value: unknown, keys: string[], depth = 0): string | null {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return findUrlByKeys(JSON.parse(trimmed) as unknown, keys, depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findUrlByKeys(item, keys, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && /^https?:\/\//i.test(val)) return val;
  }
  for (const val of Object.values(record)) {
    const hit = findUrlByKeys(val, keys, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function hasErrorResponse(payload: unknown): boolean {
  return Boolean(payload && typeof payload === "object" && "error_response" in (payload as object));
}

function validatePromotionUrl(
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
  return raw;
}

const NOOP_TRANSPORT: Transport = async () => ({ status: 0, text: "" });
const NOOP_RESOLVE = async () => null;

async function convertOne(
  link: TbLink,
  config: TbUnionConfig,
  deps: TbDeps
): Promise<ConvertResult> {
  const rawUrl = link.rawUrl;
  const isAllowed = deps.isAllowed ?? isAllowedUrl;
  const transport = deps.transport ?? NOOP_TRANSPORT;
  const resolve = deps.resolveShortLink ?? NOOP_RESOLVE;
  const cacheFn = deps.cached ?? cached;
  const limit = deps.rateLimit ?? rateLimit;
  const nowFn = deps.now ?? Date.now;

  try {
    let itemId = link.itemId;
    let landing = rawUrl;
    if (!itemId) {
      const resolved = await resolve(rawUrl, AbortSignal.timeout(config.timeoutMs));
      if (!resolved?.finalUrl) return { rawUrl, status: "unresolved" };
      landing = resolved.finalUrl;
      itemId = ITEM_ID_RE.exec(landing)?.[1] ?? null;
      if (!itemId) return { rawUrl, status: "unresolved" };
    }

    const value = config.itemValue === "id" ? itemId : landing;
    const subUnionId = deps.subUnionId;
    const cacheKey = `tbunion:${crypto
      .createHash("sha256")
      .update(`${itemId}|${config.adzoneId}|${config.method}|${subUnionId ?? ""}`, "utf8")
      .digest("hex")}`;

    const targetUrl = await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      if (!limit("tbunion", config.qps, 1_000).ok) throw new Error("tb union rate limited");
      // 归因位：淘系用 relation_id 做外部唯一标识
      const params = buildTbParams(config, value, {
        timestamp: formatTopTimestamp(nowFn()),
        subUnionId,
      });
      const res = await transport({
        url: config.apiUrl,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (res.status !== 200 || !res.text) throw new Error("tb union http error");
      const payload = JSON.parse(res.text) as unknown;
      if (hasErrorResponse(payload)) throw new Error("tb union api error");
      const picked = findUrlByKeys(payload, ["click_url", "coupon_share_url", "short_url", "url"]);
      if (!picked) throw new Error("tb union url missing");
      const valid = validatePromotionUrl(picked, isAllowed);
      if (!valid) throw new Error("tb union url rejected");
      return valid;
    });

    if (!targetUrl) return { rawUrl, status: "failed" };
    return { rawUrl, status: "converted", targetUrl };
  } catch {
    return { rawUrl, status: "failed" };
  }
}

/** 未配置（含 TB_UNION_METHOD 缺失）时返回 []，零请求 */
export async function convertTbLinks(content: string, deps: TbDeps = {}): Promise<ConvertResult[]> {
  try {
    const config = deps.config !== undefined ? deps.config : readTbUnionConfig();
    if (!config) return [];
    const links = parseTbLinks(content);
    if (!links.length) return [];
    const results: ConvertResult[] = [];
    for (const link of links) results.push(await convertOne(link, config, deps));
    return results;
  } catch {
    return [];
  }
}
