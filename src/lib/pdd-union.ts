/**
 * 拼多多进宝转链（pdd.ddk.*）。
 *
 * 与京东的差异：多多进宝不接受「商品链接」当入参，必须用 goods_sign。
 * 所以是两步：goods_id → (pdd.ddk.goods.detail) → goods_sign → (pdd.ddk.goods.promotion.url.generate) → 推广链接。
 *
 * 安全边界与 jd-union.ts 完全一致：
 * - 只有 PDD_UNION_ENABLED=1 且必填项齐全才启用，否则零请求、零写库；
 * - 网关地址只允许 https、无 userinfo，并过字符串层 SSRF 校验；
 * - 返回的推广链接必须再过 isAllowedUrl + 非上游归因，才可能变成 target_url。
 *
 * 状态说明：接口名/参数按多多进宝公开文档实现，本机没有凭据，**未与真实网关联调**。
 * 联调时若返回 error_response，按 error_msg 调 PDD_UNION_METHOD_* 即可，不用改代码。
 */
import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl } from "./ssrf.ts";
import { isUpstreamAffiliateUrl, stripShopMention } from "./jd-union-pure.ts";
import type { ConvertResult, Transport } from "./jd-union.ts";

export type PddUnionConfig = {
  clientId: string;
  clientSecret: string;
  pid: string;
  apiUrl: string;
  methodDetail: string;
  methodPromotion: string;
  timeoutMs: number;
  qps: number;
  cacheTtlMs: number;
};

export type PddDeps = {
  config?: PddUnionConfig | null | undefined;
  transport?: Transport | undefined;
  resolveShortLink?:
    ((url: string, signal: AbortSignal) => Promise<{ finalUrl: string } | null>) | undefined;
  now?: (() => number) | undefined;
  isAllowed?: ((url: string, extraHosts?: string[]) => boolean) | undefined;
  cached?: typeof cached | undefined;
  rateLimit?: typeof rateLimit | undefined;
  assertPublic?: ((url: string) => Promise<void>) | undefined;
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

/** 只有 PDD_UNION_ENABLED=1 且 4 个必填项非空才返回配置；否则 null（禁用） */
export function readPddUnionConfig(): PddUnionConfig | null {
  if (env("PDD_UNION_ENABLED") !== "1") return null;
  const clientId = env("PDD_UNION_CLIENT_ID");
  const clientSecret = env("PDD_UNION_CLIENT_SECRET");
  const pid = env("PDD_UNION_PID");
  const apiUrl = env("PDD_UNION_API_URL") || "https://gw-api.pinduoduo.com/api/router";
  if (!clientId || !clientSecret || !pid) return null;
  try {
    const url = new URL(apiUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    assertPublicUrl(apiUrl);
  } catch {
    return null;
  }
  return {
    clientId,
    clientSecret,
    pid,
    apiUrl,
    methodDetail: env("PDD_UNION_METHOD_DETAIL") || "pdd.ddk.goods.detail",
    methodPromotion: env("PDD_UNION_METHOD_PROMOTION") || "pdd.ddk.goods.promotion.url.generate",
    timeoutMs: envInt("PDD_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    qps: envInt("PDD_UNION_QPS", 2, 1, 50),
    cacheTtlMs: envInt("PDD_UNION_CACHE_TTL_MS", 600_000, 1_000, 86_400_000),
  };
}

/** 多多进宝签名：参数按 key 字典序拼 k+v，前后包 secret，MD5 大写 */
export function signPddParams(params: Record<string, string>, secret: string): string {
  let raw = secret;
  for (const key of Object.keys(params).sort()) {
    if (key === "sign") continue;
    raw += `${key}${params[key] ?? ""}`;
  }
  raw += secret;
  return crypto.createHash("md5").update(raw, "utf8").digest("hex").toUpperCase();
}

function formatSeconds(ms: number): string {
  return String(Math.floor(ms / 1000));
}

export function buildPddParams(
  config: PddUnionConfig,
  method: string,
  biz: Record<string, string>,
  opts: {
    timestamp?: string | undefined;
    signer?: ((p: Record<string, string>, s: string) => string) | undefined;
  } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    type: method,
    client_id: config.clientId,
    timestamp: opts.timestamp ?? formatSeconds(Date.now()),
    data_type: "JSON",
    version: "V1",
    ...biz,
  };
  const signer = opts.signer ?? signPddParams;
  return { ...unsigned, sign: signer(unsigned, config.clientSecret) };
}

/* ---------------- 正文链接解析 ---------------- */

const MAX_CONTENT_CHARS = 20_000;
// affiliate.ts 反向依赖本模块，不能反向 import；tests/affiliate.test.ts 锁定与 AFFILIATE_MAX_LINKS 同值。
const MAX_LINKS = 8;
const PDD_URL_RE =
  /https?:\/\/(?:[A-Za-z0-9-]+\.)*(?:pinduoduo\.com|yangkeduo\.com)\/[^\s"'<>，。！？、（）()【】]*/giu;
const GOODS_ID_RE = /[?&]goods_id=(\d{6,})/;

export type PddLink = { rawUrl: string; goodsId: string | null };

/** 只认拼多多官方域；goods_id 取不到就交给短链解析，解析不出再放弃 */
export function parsePddLinks(content: string): PddLink[] {
  const text = typeof content === "string" ? content.slice(0, MAX_CONTENT_CHARS) : "";
  const out: PddLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(PDD_URL_RE)) {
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
    out.push({ rawUrl: raw, goodsId: GOODS_ID_RE.exec(raw)?.[1] ?? null });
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

function findStringByKey(value: unknown, key: string, depth = 0): string | null {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findStringByKey(item, key, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const direct = record[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  for (const val of Object.values(record)) {
    const hit = findStringByKey(val, key, depth + 1);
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

/* ---------------- 请求 ---------------- */

const NOOP_TRANSPORT: Transport = async () => ({ status: 0, text: "" });
const NOOP_RESOLVE = async () => null;

async function requestPdd(
  config: PddUnionConfig,
  method: string,
  biz: Record<string, string>,
  transport: Transport,
  limit: typeof rateLimit,
  nowFn: () => number
): Promise<unknown | null> {
  try {
    if (!limit("pddunion", config.qps, 1_000).ok) return null;
    const params = buildPddParams(config, method, biz, { timestamp: formatSeconds(nowFn()) });
    const res = await transport({
      url: config.apiUrl,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (res.status !== 200 || !res.text) return null;
    const payload = JSON.parse(res.text) as unknown;
    if (hasErrorResponse(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

function goodsSignOf(payload: unknown): string | null {
  const sign = findStringByKey(payload, "goods_sign");
  return sign && /^[A-Za-z0-9_-]{6,}$/.test(sign) ? sign : null;
}

async function convertOne(
  link: PddLink,
  config: PddUnionConfig,
  deps: PddDeps
): Promise<ConvertResult> {
  const rawUrl = link.rawUrl;
  const isAllowed = deps.isAllowed ?? isAllowedUrl;
  const transport = deps.transport ?? NOOP_TRANSPORT;
  const resolve = deps.resolveShortLink ?? NOOP_RESOLVE;
  const cacheFn = deps.cached ?? cached;
  const limit = deps.rateLimit ?? rateLimit;
  const nowFn = deps.now ?? Date.now;

  try {
    let goodsId = link.goodsId;
    if (!goodsId) {
      // p.pinduoduo.com 短链：解析出真实页再取 goods_id
      const resolved = await resolve(rawUrl, AbortSignal.timeout(config.timeoutMs));
      if (!resolved?.finalUrl) return { rawUrl, status: "unresolved" };
      goodsId = GOODS_ID_RE.exec(resolved.finalUrl)?.[1] ?? null;
      if (!goodsId) return { rawUrl, status: "unresolved" };
    }

    const subUnionId = deps.subUnionId;
    const cacheKey = `pddunion:${crypto
      .createHash("sha256")
      .update(`${goodsId}|${config.pid}|${subUnionId ?? ""}`, "utf8")
      .digest("hex")}`;

    const targetUrl = await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      const detail = await requestPdd(
        config,
        config.methodDetail,
        { p_id: config.pid, goods_id_list: JSON.stringify([Number(goodsId)]) },
        transport,
        limit,
        nowFn
      );
      const goodsSign = detail ? goodsSignOf(detail) : null;
      if (!goodsSign) throw new Error("pdd goods_sign unresolved");

      const promotion = await requestPdd(
        config,
        config.methodPromotion,
        {
          p_id: config.pid,
          goods_sign_list: JSON.stringify([goodsSign]),
          generate_short_url: "true",
          custom_parameters: JSON.stringify(subUnionId ? { sub: subUnionId } : {}),
        },
        transport,
        limit,
        nowFn
      );
      const picked = promotion
        ? findUrlByKeys(promotion, ["mobile_short_url", "short_url", "mobile_url", "url"])
        : null;
      if (!picked) throw new Error("pdd promotion url missing");
      const valid = validatePromotionUrl(picked, isAllowed);
      if (!valid) throw new Error("pdd promotion url rejected");
      return valid;
    });

    if (!targetUrl) return { rawUrl, status: "failed" };
    return { rawUrl, status: "converted", targetUrl };
  } catch {
    return { rawUrl, status: "failed" };
  }
}

/** 未配置时返回 []（零请求）；配置了但一个链接都没解析到也返回 [] */
export async function convertPddLinks(
  content: string,
  deps: PddDeps = {}
): Promise<ConvertResult[]> {
  try {
    const config = deps.config !== undefined ? deps.config : readPddUnionConfig();
    if (!config) return [];
    const links = parsePddLinks(content);
    if (!links.length) return [];
    const results: ConvertResult[] = [];
    for (const link of links) results.push(await convertOne(link, config, deps));
    return results;
  } catch {
    return [];
  }
}
