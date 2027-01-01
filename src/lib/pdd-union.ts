/**
 * 拼多多进宝转链（pdd.ddk.*）。
 *
 * 与京东的差异：多多进宝要求 goods_sign（goods_id 已废弃）。优先用 goods_sign 直接调
 * pdd.ddk.goods.promotion.url.generate 生链；只有 URL 只带数字 goods_id（含短链解析后仍无
 * goods_sign）时，因官方 goods_id_list/detail 已下线（必 40004），本地降级 unresolved 并输出
 * 脱敏诊断 detail_goods_id_list_deprecated，不发注定失败的请求、不写缓存。
 * p.pinduoduo.com 短链 302 落点（duo_coupon_landing.html）常同时带 goods_id 与 goods_sign，
 * 因此短链解析后也优先提取 goods_sign。
 *
 * 安全边界与 jd-union.ts 完全一致：
 * - 只有 PDD_UNION_ENABLED=1 且必填项齐全才启用，否则零请求、零写库；
 * - 网关地址只允许 https、无 userinfo，并过字符串层 SSRF 校验；
 * - 返回的推广链接必须再过 isAllowedUrl + 非上游归因，才可能变成 target_url。
 *
 * 状态说明：接口名/参数按多多进宝公开文档口径实现；生产尚未配置真实凭据，
 * 真实网关联调待 PDD_UNION_* 配置后用小样本 dry-run 验证（网关返回 error_response 时
 * 会输出脱敏诊断 JSON，按 error_code/sub_code 调整 PDD_UNION_METHOD_* 即可）。
 */
import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl } from "./ssrf.ts";
import { isUpstreamAffiliateUrl, stripShopMention } from "./jd-union-pure.ts";
import { waitUnionSlot } from "./jd-union.ts";
import type { ConvertResult, Transport } from "./jd-union.ts";

export type PddUnionConfig = {
  clientId: string;
  clientSecret: string;
  pid: string;
  apiUrl: string;
  methodDetail: string;
  methodPromotion: string;
  /**
   * 关键词搜索接口（autolink 兜底挂链用）。
   * 可选：老的测试/调用方构造的字面量不带它；未配置时回落 pdd.ddk.goods.search。
   */
  methodKeyword?: string;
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
  /** 失败诊断回调（默认 console.warn 输出脱敏 JSON）；测试可注入捕获，不打印任何密钥/完整标识 */
  onDiagnostic?: ((info: PddDiagnostic) => void) | undefined;
};

export type PddDiagnostic = {
  event: "pdd_union_failed";
  stage: "goods_sign" | "detail" | "promotion" | "url_validate" | "keyword_search";
  reason: string;
  method?: string | undefined;
  httpStatus?: number | undefined;
  errorCode?: string | undefined;
  subCode?: string | undefined;
  message?: string | undefined;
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
    methodKeyword: env("PDD_UNION_METHOD_KEYWORD") || "pdd.ddk.goods.search",
    timeoutMs: envInt("PDD_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    // 对齐京东默认 10 qps；批量回填时低 qps 会把本机限流误记成 failed。
    qps: envInt("PDD_UNION_QPS", 10, 1, 50),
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
const GOODS_SIGN_RE = /^[A-Za-z0-9_\-+/=.]{6,256}$/;

export type PddLink = { rawUrl: string; goodsId: string | null; goodsSign?: string };

/** 从 URL query 取 goods_sign（兼容 goods_sign / goodsSign 大小写）；取不到返回 null */
export function extractPddGoodsSign(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    for (const [key, value] of url.searchParams) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (normalized !== "goodssign") continue;
      const sign = value.trim();
      return GOODS_SIGN_RE.test(sign) ? sign : null;
    }
  } catch {
    /* 非法 URL 直接忽略 */
  }
  return null;
}

/** 从 URL query 取数字 goods_id（兼容 URL 解析失败时回退正则）；取不到返回 null */
export function extractPddGoodsId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    for (const [key, value] of url.searchParams) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (normalized !== "goodsid") continue;
      const id = value.trim();
      if (/^\d{6,}$/.test(id)) return id;
    }
  } catch {
    /* 回退正则 */
  }
  return GOODS_ID_RE.exec(rawUrl)?.[1] ?? null;
}

/**
 * 非单品拼多多链接：file-link.pinduoduo.com 是群订单分享短链（307 → group7.html），
 * 带 group_order_id 或 /groupN.html 的也是群单页，不能当商品页/转链输入。
 */
function isPddNonProductUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase();
    if (host === "file-link.pinduoduo.com" || host.endsWith(".file-link.pinduoduo.com")) {
      return true;
    }
    if (url.searchParams.has("group_order_id")) return true;
    return /^\/group\d*\.html$/i.test(url.pathname);
  } catch {
    return false;
  }
}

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
    if (isPddNonProductUrl(raw)) continue;
    seen.add(raw);
    const goodsId = extractPddGoodsId(raw);
    const goodsSign = extractPddGoodsSign(raw);
    out.push(goodsSign ? { rawUrl: raw, goodsId, goodsSign } : { rawUrl: raw, goodsId });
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

/* ---------------- 请求 ---------------- */

const NOOP_TRANSPORT: Transport = async () => ({ status: 0, text: "" });
const NOOP_RESOLVE = async () => null;

type PddRequestFailure = {
  reason: string;
  httpStatus?: number | undefined;
  errorCode?: string | undefined;
  subCode?: string | undefined;
  message?: string | undefined;
};
type PddRequestResult = { ok: true; payload: unknown } | ({ ok: false } & PddRequestFailure);

/** 网关错误文案可能回显 pid/client_id/secret/goods_sign：先替换再截断，诊断里不出现密钥或完整标识 */
function redactPddMessage(
  text: string,
  config: PddUnionConfig,
  extraSensitive: readonly (string | null | undefined)[] = []
): string {
  let out = String(text ?? "");
  for (const value of [config.clientSecret, config.clientId, config.pid, ...extraSensitive]) {
    const v = String(value ?? "").trim();
    if (v.length >= 4) out = out.split(v).join("***");
  }
  return out.slice(0, 160);
}

/** 按 UTF-8 字节截断字符串，避免非 ASCII 的 subUnionId 在按码元截断后仍超 64 字节 */
function truncateUtf8(input: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

const PDD_UID = "xianbaoju";

/**
 * 官方文档要求 custom_parameters 带 uid（必填）、sid 可选且 JSON ≤64 字节。
 * 自营站点固定 uid=xianbaoju 做一次性授权备案，sid/sub=post_<id> 用于按帖对账；
 * 备案时只需 uid 一致，其余 key 可随请求变化。超长时逐步降级并保证 ≤64 字节。
 */
export function buildPddCustomParameters(subUnionId?: string | undefined): string {
  const raw = typeof subUnionId === "string" ? subUnionId.trim() : "";
  if (!raw) return JSON.stringify({ uid: PDD_UID });
  const full = JSON.stringify({ uid: PDD_UID, sid: raw, sub: raw });
  if (Buffer.byteLength(full, "utf8") <= 64) return full;
  const withSub = JSON.stringify({ uid: PDD_UID, sub: raw });
  if (Buffer.byteLength(withSub, "utf8") <= 64) return withSub;
  const budget = Math.max(
    1,
    64 - Buffer.byteLength(JSON.stringify({ uid: PDD_UID, sub: "" }), "utf8")
  );
  return JSON.stringify({ uid: PDD_UID, sub: truncateUtf8(raw, budget) });
}

function emitPddFailure(
  deps: PddDeps,
  config: PddUnionConfig,
  stage: PddDiagnostic["stage"],
  method: string,
  failure: PddRequestFailure,
  extraSensitive: readonly (string | null | undefined)[] = []
): void {
  const info: PddDiagnostic = {
    event: "pdd_union_failed",
    stage,
    reason: failure.reason,
    ...(method ? { method } : {}),
    ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
    ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
    ...(failure.subCode ? { subCode: failure.subCode } : {}),
    ...(failure.message
      ? { message: redactPddMessage(failure.message, config, extraSensitive) }
      : {}),
  };
  if (deps.onDiagnostic) deps.onDiagnostic(info);
  else console.warn(JSON.stringify(info));
}

async function requestPdd(
  config: PddUnionConfig,
  method: string,
  biz: Record<string, string>,
  transport: Transport,
  limit: typeof rateLimit,
  nowFn: () => number
): Promise<PddRequestResult> {
  try {
    // 本机限流有界轮询等槽（复用 jd-union.waitUnionSlot，对齐 tb-union.waitTbUnionSlot）
    if (!(await waitUnionSlot(limit, "pddunion", config))) {
      return { ok: false, reason: "rate_limited" };
    }
    const params = buildPddParams(config, method, biz, { timestamp: formatSeconds(nowFn()) });
    let res: { status: number; text: string };
    try {
      res = await transport({
        url: config.apiUrl,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      return { ok: false, reason: "network_error" };
    }
    if (res.status !== 200) {
      return { ok: false, reason: "http_error", httpStatus: res.status };
    }
    if (!res.text) return { ok: false, reason: "empty_response", httpStatus: res.status };
    let payload: unknown;
    try {
      payload = JSON.parse(res.text) as unknown;
    } catch {
      return { ok: false, reason: "parse_error", httpStatus: res.status };
    }
    if (hasErrorResponse(payload)) {
      const error = (payload as { error_response?: Record<string, unknown> }).error_response ?? {};
      const errorCode = String(error.error_code ?? error.code ?? "").trim() || undefined;
      const subCode = String(error.sub_code ?? "").trim() || undefined;
      // 拼多多把真实原因放在 sub_msg（error_msg 常只有笼统的「业务服务错误」），优先取 sub_msg。
      const subMsg = String(error.sub_msg ?? "").trim();
      const errMsg = String(error.error_msg ?? error.msg ?? "").trim();
      const message = subMsg || errMsg || undefined;
      return {
        ok: false,
        reason: "gateway_error",
        httpStatus: res.status,
        ...(errorCode ? { errorCode } : {}),
        ...(subCode ? { subCode } : {}),
        ...(message ? { message } : {}),
      };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false, reason: "network_error" };
  }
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
  const emit = (
    stage: PddDiagnostic["stage"],
    method: string,
    failure: PddRequestFailure,
    extraSensitive: readonly (string | null | undefined)[] = []
  ) => emitPddFailure(deps, config, stage, method, failure, extraSensitive);

  try {
    // 优先用 goods_sign 直接生链（goods_id 已废弃；p.pinduoduo.com 短链 302 落点常同时带 goods_id + goods_sign）。
    let goodsSign = link.goodsSign ?? extractPddGoodsSign(rawUrl);
    let goodsId = goodsSign ? null : (link.goodsId ?? extractPddGoodsId(rawUrl));
    if (!goodsSign && !goodsId) {
      const resolved = await resolve(rawUrl, AbortSignal.timeout(config.timeoutMs));
      if (!resolved?.finalUrl) return { rawUrl, status: "unresolved" };
      goodsSign = extractPddGoodsSign(resolved.finalUrl);
      if (!goodsSign) {
        goodsId = extractPddGoodsId(resolved.finalUrl);
        if (!goodsId) return { rawUrl, status: "unresolved" };
      }
    }

    if (!goodsSign && goodsId) {
      // goods_id_list/detail 已官方下线（必 40004），仅凭 goods_id 无法推导 goods_sign：
      // 本地降级 unresolved + 脱敏诊断，不发注定失败的网关请求、不写缓存（对齐 JD scene2_required）。
      emit("goods_sign", config.methodDetail, { reason: "detail_goods_id_list_deprecated" });
      return { rawUrl, status: "unresolved" };
    }
    if (!goodsSign) return { rawUrl, status: "unresolved" };

    const subUnionId = deps.subUnionId;
    const kind = goodsSign ? "sign" : "gid";
    const cacheKey = `pddunion:${crypto
      .createHash("sha256")
      .update(
        `${kind}|${goodsSign ?? goodsId ?? ""}|${config.pid}|${config.methodPromotion}|${subUnionId ?? ""}`,
        "utf8"
      )
      .digest("hex")}`;

    const targetUrl = await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      if (deps.assertPublic) await deps.assertPublic(config.apiUrl);

      const sign = goodsSign;

      const promotionRes = await requestPdd(
        config,
        config.methodPromotion,
        {
          p_id: config.pid,
          goods_sign_list: JSON.stringify([sign]),
          generate_short_url: "true",
          custom_parameters: buildPddCustomParameters(subUnionId),
        },
        transport,
        limit,
        nowFn
      );
      if (!promotionRes.ok) {
        emit("promotion", config.methodPromotion, promotionRes, [sign]);
        throw new Error("pdd promotion failed");
      }
      const picked = findUrlByKeys(promotionRes.payload, [
        "mobile_short_url",
        "short_url",
        "mobile_url",
        "url",
      ]);
      if (!picked) {
        emit("promotion", config.methodPromotion, { reason: "url_missing" }, [sign]);
        throw new Error("pdd promotion url missing");
      }
      const valid = validatePromotionUrl(picked, isAllowed);
      if (!valid) {
        emit("url_validate", config.methodPromotion, { reason: "url_rejected" }, [sign]);
        throw new Error("pdd promotion url rejected");
      }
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

/* ---------------- 关键词搜索（autolink 兜底挂链用） ---------------- */

export type PddGoodsSearchItem = {
  goodsId: string | null;
  goodsSign: string | null;
  goodsName: string;
  /** 现价（元）：min_group_price 网关单位是分，除以 100；缺失/非法返回 null */
  priceYuan: number | null;
};

/**
 * 解析 pdd.ddk.goods.search 响应：goods_search_response.goods_list[]。
 * 实测字段：goods_sign / goods_name / min_group_price（分）/ sales_tip / goods_id（数字）。
 * 任何结构异常都返回 []，绝不抛出。
 */
export function parsePddGoodsSearch(payload: unknown): PddGoodsSearchItem[] {
  try {
    const list = (
      payload as { goods_search_response?: { goods_list?: unknown } } | null | undefined
    )?.goods_search_response?.goods_list;
    if (!Array.isArray(list)) return [];
    const out: PddGoodsSearchItem[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const goodsName = String(rec.goods_name ?? "").trim();
      if (!goodsName) continue;
      const goodsSign =
        typeof rec.goods_sign === "string" && GOODS_SIGN_RE.test(rec.goods_sign)
          ? rec.goods_sign
          : null;
      const goodsId =
        typeof rec.goods_id === "string" && /^\d{6,}$/.test(rec.goods_id)
          ? rec.goods_id
          : typeof rec.goods_id === "number" &&
              Number.isSafeInteger(rec.goods_id) &&
              rec.goods_id > 0
            ? String(rec.goods_id)
            : null;
      const cents = Number(rec.min_group_price);
      const priceYuan =
        Number.isFinite(cents) && cents > 0 && Number.isSafeInteger(cents) ? cents / 100 : null;
      out.push({ goodsId, goodsSign, goodsName, priceYuan });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 按关键词搜索拼多多联盟商品（仅 autolink 兜底挂链使用，常规转链不走这里）。
 *
 * 实测口径：keyword/page/page_size/pid/custom_parameters 全部是**顶层参数**——
 * 放进 param_json 会被网关忽略或直接报错；不带 pid 报 50001 未备案。
 * 复用既有 QPS 限流 / in-flight TTL 缓存 / boundedTransport；deadline 到点后
 * 不再发起新请求（纳入 INGEST_AFFILIATE_BUDGET_MS 整轮预算）。
 * 未配置返回 []（零请求）；失败诊断沿用 emitPddFailure（脱敏）。
 */
export async function searchPddGoodsByKeyword(
  keyword: string,
  deps: PddDeps = {},
  opts: { deadline?: number | undefined; pageSize?: number | undefined } = {}
): Promise<PddGoodsSearchItem[]> {
  try {
    const config = deps.config !== undefined ? deps.config : readPddUnionConfig();
    const kw = String(keyword ?? "").trim();
    if (!config || !kw) return [];
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return [];
    const pageSize = Math.min(50, Math.max(1, Math.floor(opts.pageSize ?? 10)));
    const cacheFn = deps.cached ?? cached;
    const limit = deps.rateLimit ?? rateLimit;
    const nowFn = deps.now ?? Date.now;
    const transport = deps.transport ?? NOOP_TRANSPORT;
    const cacheKey = `pddunion:search:${crypto
      .createHash("sha256")
      .update(
        `${kw}|${config.pid}|${config.methodKeyword ?? "pdd.ddk.goods.search"}|${pageSize}`,
        "utf8"
      )
      .digest("hex")}`;

    return await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      const res = await requestPdd(
        config,
        config.methodKeyword ?? "pdd.ddk.goods.search",
        {
          pid: config.pid,
          keyword: kw,
          page: "1",
          page_size: String(pageSize),
          custom_parameters: buildPddCustomParameters(deps.subUnionId),
        },
        transport,
        limit,
        nowFn
      );
      if (!res.ok) {
        emitPddFailure(
          deps,
          config,
          "keyword_search",
          config.methodKeyword ?? "pdd.ddk.goods.search",
          res,
          [kw]
        );
        return [];
      }
      return parsePddGoodsSearch(res.payload);
    });
  } catch {
    return [];
  }
}
