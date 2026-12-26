/**
 * 淘宝联盟（阿里妈妈 TOP 网关）转链。
 *
 * 两种 method：
 * 1. `taobao.tbk.dg.general.link.convert`（万能转链，2026-12-24 生产实测可用，scope 28308）：
 *    输入支持 material_list（推广短链/物料，如 s.click.taobao.com、uland.taobao.com）与
 *    item_id_list（商品 ID），单次批量上限 5。m.tb.cn / s.tb.cn 等短链是 HTML 中间页，
 *    需先抓页抽出 s.click / uland 目标后再送网关（实测 m.tb.cn 30/30、s.tb.cn 3/3 可提取）。
 *    **不能下发 relation_id**：实测带 relation_id 会被网关拒绝（code=15/sub_code=52
 *    「当前pid非渠道专属推广位」），因此该路径不传归因位。
 * 2. 旧权限包接口（material.optional / item.convert 等）：保留既有「TB_UNION_METHOD 必填不猜」
 *    与 relation_id 归因行为，供已有权限包与回归测试兼容。
 *
 * 安全边界同 jd-union.ts：未启用零请求；网关必须 https 且过 SSRF 校验；
 * 抓取短链中转页前校验公网地址且只允许 tb.cn 域；返回链接必须过 isAllowedUrl
 * 且无上游归因才可能落库。
 */
import crypto from "node:crypto";

import { cached } from "./cache.ts";
import { rateLimit } from "./ratelimit.ts";
import { isAllowedUrl } from "./allowlist.ts";
import { assertPublicUrl, assertPublicUrlDeep } from "./ssrf.ts";
import { MAX_TEXT_BYTES, readTextLimited } from "./read-text.ts";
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

/** 淘宝短链中间页抓取结果：200 返回 HTML；3xx 返回 location 交给调用方判定 */
export type TbPageResult = {
  status: number;
  text: string;
  location?: string | undefined;
};

export type TbPageFetcher = (url: string, signal: AbortSignal) => Promise<TbPageResult | null>;

/** 万能转链输入：物料 URL 走 material_list，商品 ID 走 item_id_list */
export type TbGeneralInput = { kind: "material" | "item"; value: string };

export type TbDeps = {
  config?: TbUnionConfig | null | undefined;
  transport?: Transport | undefined;
  resolveShortLink?:
    ((url: string, signal: AbortSignal) => Promise<{ finalUrl: string } | null>) | undefined;
  /** 短链中间页抓取（GET），默认 defaultTbPageFetcher；测试可注入离线桩 */
  fetchHtml?: TbPageFetcher | undefined;
  now?: (() => number) | undefined;
  isAllowed?: ((url: string, extraHosts?: string[]) => boolean) | undefined;
  cached?: typeof cached | undefined;
  rateLimit?: typeof rateLimit | undefined;
  /** 本机限流等槽（默认 waitTbUnionSlot）；测试可注入以控制等待节奏 */
  waitTbUnionSlot?: typeof waitTbUnionSlot | undefined;
  /** 整轮 deadline signal（可选）：抓页与 config.timeoutMs 取更早到期者，不覆盖既有预算 */
  signal?: AbortSignal | undefined;
  subUnionId?: string | undefined;
};

/** 任一输入 signal 先 abort 即 abort：与 affiliate.ts 的 combineAbortSignals 同语义（避免反向依赖） */
function combineAbortSignals(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

const TB_SLOT_POLL_MS = 40;
const TB_SLOT_WAIT_CAP_MS = 1_000;
const defaultSlotSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 本机令牌桶等一个槽位：轮询 rateLimit（不绕过限流、不提高 qps、不发网关请求），
 * 直到返回 ok 或达到 min(1000ms, config.timeoutMs) 上限；qps<=0 直接失败。
 * 成功时已由 rateLimit 扣下该槽位，调用方随后直接发一次网关请求即可。
 */
export async function waitTbUnionSlot(
  limit: typeof rateLimit,
  config: TbUnionConfig,
  sleep: (ms: number) => Promise<void> = defaultSlotSleep,
  nowFn: () => number = Date.now
): Promise<boolean> {
  if (!Number.isFinite(config.qps) || config.qps <= 0) return false;
  const capMs = Math.min(TB_SLOT_WAIT_CAP_MS, config.timeoutMs);
  const start = nowFn();
  for (;;) {
    if (limit("tbunion", config.qps, 1_000).ok) return true;
    const elapsed = nowFn() - start;
    // 固定 40ms 轮询，最后一次轮询不得越过上限
    if (elapsed + TB_SLOT_POLL_MS > capMs) return false;
    await sleep(TB_SLOT_POLL_MS);
  }
}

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
 * 仅显式传 { allowMissingMethod: true } 的诊断探针可跳过 method 门控（探针自身覆盖 method），
 * 生产默认调用行为不变。
 */
export function readTbUnionConfig(opts?: { allowMissingMethod?: boolean }): TbUnionConfig | null {
  if (env("TB_UNION_ENABLED") !== "1") return null;
  const appKey = env("TB_UNION_APP_KEY");
  const appSecret = env("TB_UNION_APP_SECRET");
  const adzoneId = env("TB_UNION_ADZONE_ID");
  const method = env("TB_UNION_METHOD");
  const apiUrl = env("TB_UNION_API_URL") || "https://eco.taobao.com/router/rest";
  if (!appKey || !appSecret || !adzoneId || (!opts?.allowMissingMethod && !method)) return null;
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
    method: method || "",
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

/** 万能转链方法名（生产 TB_UNION_METHOD 需显式设成该值） */
export const TB_GENERAL_LINK_METHOD = "taobao.tbk.dg.general.link.convert";

/**
 * 万能转链参数：与 buildTbParams 的差异：
 * - 用 material_list 或 item_id_list 承载批量输入（单次 ≤5，逗号拼接）；
 * - **不带 relation_id**：该接口不接受非渠道专属 PID 的 relation_id（实测 code=15/sub_code=52）。
 */
export function buildTbGeneralParams(
  config: TbUnionConfig,
  kind: TbGeneralInput["kind"],
  values: string,
  opts: {
    timestamp?: string | undefined;
    signer?: ((p: Record<string, string>, s: string) => string) | undefined;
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
    [kind === "item" ? "item_id_list" : "material_list"]: values,
  };
  if (config.session) unsigned.session = config.session;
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
  const waitSlot = deps.waitTbUnionSlot ?? waitTbUnionSlot;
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
      if (!(await waitSlot(limit, config))) throw new Error("tb union rate limited");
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

/* ---------------- 万能转链（taobao.tbk.dg.general.link.convert） ---------------- */

const GENERAL_BATCH_SIZE = 5;
const TB_PAGE_MAX_HOPS = 2;
const TB_PAGE_FETCH_CONCURRENCY = 4;
const TB_PAGE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TB_ITEM_HOSTS = new Set([
  "item.taobao.com",
  "detail.tmall.com",
  "chaoshi.tmall.com",
  "item.m.taobao.com",
  "detail.m.tmall.com",
]);
const SCLICK_TARGET_RE = /(?:https?:)?\/\/s\.click\.taobao\.com\/t\?[^\s"'<>\\]+/i;
const ULAND_TARGET_RE = /(?:https?:)?\/\/uland\.taobao\.com\/[^\s"'<>\\]+/i;
const ITEM_TARGET_RE =
  /(?:https?:)?\/\/(?:item\.taobao\.com|item\.m\.taobao\.com|detail\.tmall\.com|detail\.m\.tmall\.com|chaoshi\.tmall\.com)\/item\.htm\?[^\s"'<>\\]+/i;

function isTbShortHost(host: string): boolean {
  return host === "tb.cn" || host.endsWith(".tb.cn");
}

/** 中间页常把 URL 放在 JSON/JS 字符串里（转义斜杠、\\u0026、&amp;），先还原再抽 */
function decodeTbPageHtml(html: string): string {
  // 解码窗口与 read-text.ts 的 2MB 响应体上限对齐，避免大页面尾部目标被截掉
  return html
    .slice(0, MAX_TEXT_BYTES)
    .replace(/\\\//g, "/")
    .replace(/\\u002f/gi, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u003d/gi, "=")
    .replace(/\\u003f/gi, "?")
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"');
}

function normalizeTbTargetUrl(raw: string): string {
  let url = raw.trim().replace(/[.,;)\]}]+$/, "");
  if (url.startsWith("//")) url = `https:${url}`;
  else if (/^http:\/\//i.test(url)) url = `https://${url.slice("http://".length)}`;
  return url;
}

/**
 * 从淘系短链中间页 HTML 抽取可送万能转链的目标：
 * 优先 s.click /t?...，其次 uland，再其次商品直链（有数字 ID 走 item_id_list，否则当物料 URL）。
 * 实测 m.tb.cn 页面常同时出现 scanError 字样但仍带真实目标，不能按页面文案判失败。
 */
export function extractTbTargetFromHtml(html: string): TbGeneralInput | null {
  if (typeof html !== "string" || !html) return null;
  const text = decodeTbPageHtml(html);
  const sclick = SCLICK_TARGET_RE.exec(text);
  if (sclick) return { kind: "material", value: normalizeTbTargetUrl(sclick[0]) };
  const uland = ULAND_TARGET_RE.exec(text);
  if (uland) return { kind: "material", value: normalizeTbTargetUrl(uland[0]) };
  const item = ITEM_TARGET_RE.exec(text);
  if (item) {
    const value = normalizeTbTargetUrl(item[0]);
    const id = ITEM_ID_RE.exec(value)?.[1];
    return id ? { kind: "item", value: id } : { kind: "material", value };
  }
  return null;
}

/** 已是可直接送网关的淘系目标（s.click / uland / 商品直链）时返回输入，否则 null */
function classifyTbDirectTarget(raw: string): TbGeneralInput | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (host === "s.click.taobao.com" || host === "uland.taobao.com") {
    return { kind: "material", value: raw };
  }
  if (TB_ITEM_HOSTS.has(host)) {
    const id = ITEM_ID_RE.exec(raw)?.[1];
    if (id) return { kind: "item", value: id };
    return { kind: "material", value: raw };
  }
  return null;
}

/** 默认中间页抓取：仅允许 tb.cn 域，入口过公网/内网校验，3xx 只回 location 不自动跟随 */
export async function defaultTbPageFetcher(
  url: string,
  signal: AbortSignal
): Promise<TbPageResult | null> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    if (!isTbShortHost(parsed.hostname.toLowerCase())) return null;
    await assertPublicUrlDeep(url, undefined, { rejectNonDefaultPort: true });
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": TB_PAGE_UA, Accept: "text/html,application/xhtml+xml,*/*" },
      signal,
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      await res.body?.cancel();
      return location ? { status: res.status, text: "", location } : null;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    const text = await readTextLimited(res).catch(() => "");
    if (!text) return null;
    return { status: 200, text };
  } catch {
    return null;
  }
}

async function resolveTbPageInput(
  rawUrl: string,
  config: TbUnionConfig,
  deps: TbDeps
): Promise<TbGeneralInput | null> {
  const fetchHtml = deps.fetchHtml ?? defaultTbPageFetcher;
  // 单条短链所有跳共享 config.timeoutMs 上限，并与整轮 deadline 取更早到期者；
  // 不覆盖 affiliate.ts boundedTbFetchHtml 组合进来的预算 signal。
  const pageTimeout = AbortSignal.timeout(config.timeoutMs);
  let current = rawUrl;
  for (let hop = 0; hop <= TB_PAGE_MAX_HOPS; hop++) {
    let page: TbPageResult | null;
    try {
      const signal = deps.signal ? combineAbortSignals(deps.signal, pageTimeout) : pageTimeout;
      page = await fetchHtml(current, signal);
    } catch {
      return null;
    }
    if (!page) return null;
    if (page.location) {
      let next: string;
      try {
        next = new URL(page.location, current).toString();
      } catch {
        return null;
      }
      const direct = classifyTbDirectTarget(next);
      if (direct) return direct;
      try {
        if (!isTbShortHost(new URL(next).hostname.toLowerCase()) || next === current) return null;
      } catch {
        return null;
      }
      current = next;
      continue;
    }
    if (page.status !== 200 || !page.text) return null;
    return extractTbTargetFromHtml(page.text);
  }
  return null;
}

async function resolveGeneralInput(
  link: TbLink,
  config: TbUnionConfig,
  deps: TbDeps
): Promise<TbGeneralInput | null> {
  let host: string;
  try {
    host = new URL(link.rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (isTbShortHost(host)) return resolveTbPageInput(link.rawUrl, config, deps);
  const direct = classifyTbDirectTarget(link.rawUrl);
  if (direct) return direct;
  // www.taobao.com / store.taobao.com / pages-* 等其它淘系链直接作为物料交给网关判定
  return { kind: "material", value: link.rawUrl };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractGeneralEntries(
  payload: unknown,
  kind: TbGeneralInput["kind"]
): Record<string, unknown>[] {
  const root = asRecord(payload);
  const response = asRecord(root?.tbk_dg_general_link_convert_response);
  const data = asRecord(response?.data);
  if (!data) return [];
  const container = asRecord(kind === "item" ? data.item_url_list : data.material_url_list);
  const listKey = kind === "item" ? "item_url_list" : "material_url_list";
  const list = container?.[listKey];
  if (!Array.isArray(list)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of list) {
    const record = asRecord(item);
    if (record) out.push(record);
  }
  return out;
}

function generalEntryFailed(entry: Record<string, unknown>): boolean {
  const code = entry.code;
  if (code === undefined || code === null || code === "" || code === 0 || code === "0")
    return false;
  return true;
}

function generalEntryKey(entry: Record<string, unknown>, kind: TbGeneralInput["kind"]): string {
  const raw = kind === "item" ? entry.input_item_id : entry.input_material_url;
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number") return String(raw);
  return "";
}

function pickGeneralTargetUrl(
  entry: Record<string, unknown>,
  isAllowed: (url: string, extraHosts?: string[]) => boolean
): string | null {
  const dto = asRecord(entry.link_info_dto);
  if (!dto) return null;
  const keys = [
    "coupon_short_url",
    "cps_short_url",
    "coupon_long_url",
    "cps_long_url",
    "short_url",
    "url",
    "click_url",
  ];
  for (const key of keys) {
    const value = dto[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const valid = validatePromotionUrl(trimmed, isAllowed);
    if (valid) return valid;
  }
  return null;
}

/** 单批 ≤5 个输入调用万能转链，结果按 input_material_url / input_item_id 映射回每个输入 */
async function sendGeneralBatch(
  kind: TbGeneralInput["kind"],
  values: string[],
  config: TbUnionConfig,
  deps: TbDeps,
  isAllowed: (url: string, extraHosts?: string[]) => boolean
): Promise<Map<string, string | null>> {
  const outcome = new Map<string, string | null>();
  for (const value of values) outcome.set(value, null);
  try {
    const limit = deps.rateLimit ?? rateLimit;
    const waitSlot = deps.waitTbUnionSlot ?? waitTbUnionSlot;
    if (!(await waitSlot(limit, config))) return outcome;
    const transport = deps.transport ?? NOOP_TRANSPORT;
    const nowFn = deps.now ?? Date.now;
    const params = buildTbGeneralParams(config, kind, values.join(","), {
      timestamp: formatTopTimestamp(nowFn()),
    });
    const res = await transport({
      url: config.apiUrl,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (res.status !== 200 || !res.text) return outcome;
    const payload = JSON.parse(res.text) as unknown;
    if (hasErrorResponse(payload)) return outcome;
    const entries = extractGeneralEntries(payload, kind);
    const byKey = new Map<string, Record<string, unknown>>();
    for (const entry of entries) {
      const key = generalEntryKey(entry, kind);
      if (key) byKey.set(key, entry);
    }
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      if (value === undefined) continue;
      let entry = byKey.get(value);
      if (!entry && entries.length === values.length) entry = entries[index];
      if (!entry || generalEntryFailed(entry)) {
        outcome.set(value, null);
        continue;
      }
      outcome.set(value, pickGeneralTargetUrl(entry, isAllowed));
    }
  } catch {
    return outcome;
  }
  return outcome;
}

async function convertGeneral(
  links: TbLink[],
  config: TbUnionConfig,
  deps: TbDeps
): Promise<ConvertResult[]> {
  const isAllowed = deps.isAllowed ?? isAllowedUrl;
  const cacheFn = deps.cached ?? cached;

  // 1) 每条 rawUrl → 转链输入；tb.cn 中间页并发抓页但限制波次，单条失败只丢自己
  const inputs: (TbGeneralInput | null)[] = [];
  for (let start = 0; start < links.length; start += TB_PAGE_FETCH_CONCURRENCY) {
    const slice = links.slice(start, start + TB_PAGE_FETCH_CONCURRENCY);
    const resolved = await Promise.all(
      slice.map((link) => resolveGeneralInput(link, config, deps))
    );
    for (const input of resolved) inputs.push(input);
  }

  const results: ConvertResult[] = links.map((link) => ({
    rawUrl: link.rawUrl,
    status: "unresolved",
  }));

  // 2) 按输入类型分组去重，每 5 个一批调用网关
  const groups: Record<TbGeneralInput["kind"], Map<string, number[]>> = {
    material: new Map(),
    item: new Map(),
  };
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    if (!input) continue;
    const bucket = groups[input.kind];
    const indexes = bucket.get(input.value);
    if (indexes) indexes.push(index);
    else bucket.set(input.value, [index]);
  }

  const kinds: TbGeneralInput["kind"][] = ["material", "item"];
  const tasks: Promise<void>[] = [];
  for (const kind of kinds) {
    const entries = [...groups[kind].entries()];
    for (let start = 0; start < entries.length; start += GENERAL_BATCH_SIZE) {
      const chunk = entries.slice(start, start + GENERAL_BATCH_SIZE);
      tasks.push(
        (async () => {
          let batchPromise: Promise<Map<string, string | null>> | null = null;
          const runBatch = (): Promise<Map<string, string | null>> => {
            if (!batchPromise) {
              batchPromise = sendGeneralBatch(
                kind,
                chunk.map(([value]) => value),
                config,
                deps,
                isAllowed
              );
            }
            return batchPromise;
          };
          await Promise.all(
            chunk.map(async ([value, indexes]) => {
              const digest = crypto
                .createHash("sha256")
                .update(`${kind}|${value}|${config.adzoneId}|${config.method}`, "utf8")
                .digest("hex");
              let target: string | null = null;
              try {
                target = await cacheFn(`tbunion:general:${digest}`, config.cacheTtlMs, async () => {
                  const outcome = await runBatch();
                  const url = outcome.get(value);
                  if (!url) throw new Error("tb union general failed");
                  return url;
                });
              } catch {
                target = null;
              }
              for (const index of indexes) {
                const link = links[index];
                if (!link) continue;
                results[index] = target
                  ? { rawUrl: link.rawUrl, status: "converted", targetUrl: target }
                  : { rawUrl: link.rawUrl, status: "failed" };
              }
            })
          );
        })()
      );
    }
  }
  await Promise.all(tasks);
  return results;
}

/** 未配置（含 TB_UNION_METHOD 缺失）时返回 []，零请求 */
export async function convertTbLinks(content: string, deps: TbDeps = {}): Promise<ConvertResult[]> {
  try {
    const config = deps.config !== undefined ? deps.config : readTbUnionConfig();
    if (!config) return [];
    const links = parseTbLinks(content);
    if (!links.length) return [];
    if (config.method === TB_GENERAL_LINK_METHOD) return await convertGeneral(links, config, deps);
    const results: ConvertResult[] = [];
    for (const link of links) results.push(await convertOne(link, config, deps));
    return results;
  } catch {
    return [];
  }
}
