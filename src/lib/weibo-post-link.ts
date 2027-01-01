/**
 * 微博正文 permalink（weibo.com/<uid>/<bid> / m.weibo.cn/detail/<id>）→ 京东活动落地页解析。
 *
 * 保守补链口径（2027-01-01，用户选定「保守补链」）：
 * - 只用蜘蛛 UA（Baiduspider/2.0，复用 weibo-shop.ts）读 SSR 正文，不登录、不改正文原文；
 * - 仅认 `weibo.com/<uid>/<bid>`（9 位 base62 bid）与 `m.weibo.cn/detail/<id>`（仅作抓取/规范化源，
 *   不在 allowlist，不能直接作 raw_url，取到 uid/bid 后归一化为 weibo.com permalink）；
 *   13 位数字 mid 会落「微博-出错了」，不支持；
 * - 内链包装展开顺序固定：weibo.cn/sinaurl?u= → shop.sc.weibo.com/h5/sclick/index?sign=...&url=
 *   （必须解 url= 判宿主，sclick 包淘宝券是已知反例）→ t.cn 最后跟随；
 * - 只允许 active：isAllowedUrl → classifyJdLanding().kind === "active" →
 *   extractJdMaterialId().type === "activity" → canPromoteInScene("1","activity")；
 *   淘宝券/纯口令/SKU/jd-other 一律静默 skip；
 * - 纯逻辑 + 注入 fetch，顶层禁 import db.ts；单跳 3s / 共享 ingest 5s 预算，
 *   每 permalink 最多 1 次 SSR + 4 个候选 + 2 次落地跳转；绝不抛错到调用方。
 */
import { isAllowedUrl } from "./allowlist.ts";
import { extractInboundUrls } from "./inbound-links.ts";
import { canPromoteInScene } from "./jd-union-pure.ts";
import { extractJdMaterialId, stripTrackingParams } from "./jd-union.ts";
import {
  SPIDER_UA,
  cleanJdLanding,
  classifyJdLanding,
  resolveWeiboShopLink,
} from "./weibo-shop.ts";
import type { WeiboShopFetchNoRedirect, WeiboShopFetchText } from "./weibo-shop.ts";

export type WeiboPostFetchText = WeiboShopFetchText;
export type WeiboPostFetchNoRedirect = WeiboShopFetchNoRedirect;
/** t.cn 短链解析注入口：返回最终落地 URL（或 null） */
export type WeiboPostResolve = (
  url: string,
  signal: AbortSignal
) => Promise<string | null> | string | null;

export type WeiboPostDeps = {
  fetchText?: WeiboPostFetchText | undefined;
  fetchNoRedirect?: WeiboPostFetchNoRedirect | undefined;
  resolve?: WeiboPostResolve | undefined;
  /** 外部预算信号（如 affiliate.ts 整轮预算），与 5s 共享预算取更早到期者 */
  signal?: AbortSignal | undefined;
  /** 绝对截止时刻（epoch ms）；与 signal 同时受控 */
  deadline?: number | undefined;
  /** 无 deadline 时的默认预算，默认 5000ms */
  budgetMs?: number | undefined;
};

export type WeiboPostSkipReason =
  "skip_no_url" | "skip_taobao" | "skip_sku" | "skip_other" | "failed_resolve";

export type WeiboPostResolveStats = {
  permalinks: number;
  ssrOk: number;
  ssrFailed: number;
  candidates: number;
  active: number;
  failed_resolve: number;
  skip_sku: number;
  skip_taobao: number;
  skip_no_url: number;
  skip_other: number;
};

export type WeiboPostResolveResult = {
  /** active 京东落地 URL → weibo.com/<uid>/<bid> permalink */
  landings: Map<string, string>;
  stats: WeiboPostResolveStats;
};

type WeiboPostForm = "permalink" | "detail";
type ParsedWeiboPost = {
  form: WeiboPostForm;
  uid?: string;
  bid: string;
  canonical: string;
};

const HOP_TIMEOUT_MS = 3_000;
const INGEST_BUDGET_MS = 5_000;
const SHORTLINK_TIMEOUT_MS = 1_200;
const MAX_PERMALINKS = 8;
const MAX_CANDIDATES_PER_POST = 4;
const MAX_LANDING_HOPS_PER_POST = 2;
const MAX_SCAN_URLS = 64;

const PERMALINK_PATH_RE = /^\/(\d{5,12})\/([A-Za-z0-9]{9})\/?$/;
const DETAIL_PATH_RE = /^\/detail\/([A-Za-z0-9]{9}|\d{13,19})\/?$/;
const TAOBAO_DOMAINS = ["taobao.com", "tmall.com", "tmall.hk", "tb.cn"];
const JD_UNION_HOSTS = ["union-click.jd.com", "u.jd.com", "3.cn"];

/** 与 html.ts:252-287 同口径的单轮实体解码：一次正则扫描，解出的 & 不再二次解码 */
const HTML_ENTITY_RE = /&(?:(nbsp|lt|gt|quot|apos|amp)|#(x[0-9a-fA-F]+|\d+));/g;
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

function decodeHtmlOnce(raw: string): string {
  return raw.replace(
    HTML_ENTITY_RE,
    (match, named: string | undefined, numeric: string | undefined) => {
      if (named) return NAMED_ENTITIES[named] ?? match;
      if (!numeric) return match;
      const hex = numeric.startsWith("x");
      const digits = hex ? numeric.slice(1) : numeric;
      if (digits.length > 8) return match;
      const cp = Number.parseInt(digits, hex ? 16 : 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return match;
      }
      return String.fromCodePoint(cp);
    }
  );
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(String(raw ?? "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith(`.${domain}`);
}

function isTaobaoUrl(raw: string): boolean {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  return TAOBAO_DOMAINS.some((domain) => hostMatches(url.hostname, domain));
}

function isJdUnionClick(raw: string): boolean {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  return JD_UNION_HOSTS.some((domain) => hostMatches(url.hostname, domain));
}

function isTcnUrl(raw: string): boolean {
  const url = parseHttpUrl(raw);
  return Boolean(
    url && (url.hostname.toLowerCase() === "t.cn" || url.hostname.toLowerCase() === "www.t.cn")
  );
}

function isSinaurl(raw: string): boolean {
  const url = parseHttpUrl(raw);
  return Boolean(
    url &&
    (url.hostname.toLowerCase() === "weibo.cn" || url.hostname.toLowerCase() === "www.weibo.cn") &&
    url.pathname === "/sinaurl" &&
    url.searchParams.has("u")
  );
}

function isSclick(raw: string): boolean {
  const url = parseHttpUrl(raw);
  return Boolean(
    url &&
    url.hostname.toLowerCase() === "shop.sc.weibo.com" &&
    url.pathname === "/h5/sclick/index" &&
    url.searchParams.has("url")
  );
}

/** 只认两种形态；13 位数字 mid permalink 直接拒绝（会落微博-出错了） */
export function isWeiboPostUrl(raw: string): boolean {
  return parseWeiboPost(raw) !== null;
}

function parseWeiboPost(raw: string): ParsedWeiboPost | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "weibo.com" || host === "www.weibo.com") {
    const m = PERMALINK_PATH_RE.exec(url.pathname);
    if (!m) return null;
    const [, uid, bid] = m;
    return { form: "permalink", uid, bid, canonical: `https://weibo.com/${uid}/${bid}` };
  }
  if (host === "m.weibo.cn") {
    const m = DETAIL_PATH_RE.exec(url.pathname);
    if (!m) return null;
    const bid = m[1];
    return { form: "detail", bid, canonical: `https://m.weibo.cn/detail/${bid}` };
  }
  return null;
}

/** 从已做过单轮实体解码的文本里抽锚点 href（不再做二次实体解码） */
function anchorHrefsOf(decoded: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of decoded.matchAll(re)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim().slice(0, 800);
    if (!/^https?:\/\//i.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * 从正文（含 HTML 锚点）抽取微博正文 permalink / detail 源链。
 * 单轮实体解码后按 stripTrackingParams 去重保序；m.weibo.cn/detail 原样保留为抓取源，
 * 待 resolveWeiboPostCandidates 取到 uid 后归一化成 https://weibo.com/<uid>/<bid>。
 */
export function extractWeiboPostLinks(text: string, max = MAX_SCAN_URLS): string[] {
  if (typeof text !== "string" || !text) return [];
  const decoded = decodeHtmlOnce(text);
  const candidates = [...extractInboundUrls(decoded, MAX_SCAN_URLS), ...anchorHrefsOf(decoded)];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const parsed = parseWeiboPost(raw);
    if (!parsed) continue;
    const key = stripTrackingParams(parsed.canonical);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(parsed.canonical);
    if (out.length >= Math.max(0, max)) break;
  }
  return out;
}

/** 方括号配平截取 `$render_data = [...]`，用 JSON.parse 解析（避免正则截断嵌套对象） */
function balancedJsonArray(source: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

type SsrPayload = { text: string; uid?: string; bid?: string };

/** 解析 m.weibo.cn/detail 的 `$render_data` / `$CONFIG` / `<a href>` SSR 正文 */
function parseSsrHtml(html: string): SsrPayload | null {
  const markerIndex = html.indexOf("$render_data");
  if (markerIndex >= 0) {
    const eq = html.indexOf("[", markerIndex);
    if (eq > markerIndex && eq - markerIndex < 40) {
      const arrayText = balancedJsonArray(html, eq);
      if (arrayText) {
        try {
          const data = JSON.parse(arrayText) as unknown;
          const first = Array.isArray(data) ? data[0] : data;
          const status = (first as { status?: Record<string, unknown> } | null)?.status;
          if (status && typeof status.text === "string") {
            const user = status.user as { id?: number | string } | undefined;
            const uid = user?.id !== undefined ? String(user.id) : undefined;
            const bid = typeof status.bid === "string" ? status.bid : undefined;
            return { text: status.text, ...(uid ? { uid } : {}), ...(bid ? { bid } : {}) };
          }
        } catch {
          // 落到单字段正则兜底
        }
      }
    }
    // 单字段正则兜底："text": "..."（仅解这一个 JSON 字符串，不二次解码 HTML 实体）
    const m = /"text"\s*:\s*("(?:\\.|[^"\\])*")/.exec(html.slice(markerIndex));
    if (m?.[1]) {
      try {
        const text = JSON.parse(m[1]) as unknown;
        if (typeof text === "string") return { text };
      } catch {
        // 落到锚点路径
      }
    }
  }
  if (html.includes("$CONFIG") || /<a\b/i.test(html)) return { text: html };
  return null;
}

function defaultFetchText(
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
): Promise<{ status: number; text: string }> {
  return (async () => {
    const res = await fetch(url, {
      method: "GET",
      headers: init.headers,
      redirect: "manual",
      signal: init.signal,
    });
    const text = res.status === 200 ? await res.text().catch(() => "") : "";
    return { status: res.status, text };
  })();
}

function defaultFetchNoRedirect(
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
): Promise<{ status: number; location?: string }> {
  return (async () => {
    const res = await fetch(url, {
      method: "GET",
      headers: init.headers,
      redirect: "manual",
      signal: init.signal,
    });
    const location = res.headers.get("location") ?? undefined;
    return { status: res.status, ...(location ? { location } : {}) };
  })();
}

/** 默认 t.cn 解析：manual 跟随至多 2 跳，受 1200ms 与共享预算限制 */
function defaultResolve(
  fetchNoRedirect: WeiboPostFetchNoRedirect,
  url: string,
  signal: AbortSignal
): Promise<string | null> {
  return (async () => {
    let current = url;
    for (let hop = 0; hop < 2; hop++) {
      const res = await fetchNoRedirect(current, {
        headers: { "User-Agent": SPIDER_UA },
        signal,
      });
      if (res.status >= 200 && res.status < 300) return current;
      if (res.status >= 300 && res.status < 400 && res.location) {
        current = new URL(res.location, current).toString();
        continue;
      }
      return null;
    }
    return null;
  })();
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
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

/** active-only 分类闸门：淘宝券 / SKU / jd-other / 非白名单全部静默 skip */
function classifyActiveOnly(url: string): { active: string } | { skip: WeiboPostSkipReason } {
  if (isTaobaoUrl(url)) return { skip: "skip_taobao" };
  if (!isAllowedUrl(url)) return { skip: "skip_other" };
  const classified = classifyJdLanding(url);
  if (!classified) return { skip: "skip_other" };
  if (classified.kind === "item") return { skip: "skip_sku" };
  if (classified.kind !== "active") return { skip: "skip_other" };
  if (extractJdMaterialId(classified.landing)?.type !== "activity") return { skip: "skip_other" };
  if (!canPromoteInScene("1", "activity")) return { skip: "skip_other" };
  return { active: cleanJdLanding(classified.landing) };
}

type HopContext = {
  deps: WeiboPostDeps;
  fetchText: WeiboPostFetchText;
  fetchNoRedirect: WeiboPostFetchNoRedirect;
  signal: AbortSignal;
  deadline: number;
  used: number;
};

function hopSignal(ctx: HopContext, capMs = HOP_TIMEOUT_MS): AbortSignal | null {
  const remaining = Math.min(capMs, ctx.deadline - Date.now());
  if (remaining <= 0 || ctx.signal.aborted) return null;
  return combineSignals([ctx.signal, AbortSignal.timeout(Math.max(1, remaining))]);
}

/**
 * 单候选展开：sinaurl → sclick（解 url= 判宿主）→ t.cn 最后跟随（1200ms）。
 * 每 permalink 至多 2 次落地跳转；union-click.jd.com/jdc 交 resolveWeiboShopLink 三跳。
 */
async function expandCandidate(
  candidate: string,
  ctx: HopContext
): Promise<{ active: string } | { skip: WeiboPostSkipReason }> {
  let current = candidate;
  const seen = new Set<string>();
  // 包装层解包（不消耗落地跳转预算，仅做 URL 解码与宿主判定）
  for (let unwrap = 0; unwrap < 4; unwrap++) {
    if (seen.has(current)) return { skip: "failed_resolve" };
    seen.add(current);
    if (isSinaurl(current)) {
      const inner = new URL(current).searchParams.get("u") ?? "";
      if (!inner) return { skip: "skip_no_url" };
      current = inner.trim();
      continue;
    }
    if (isSclick(current)) {
      const sclickUrl = current;
      const inner = new URL(sclickUrl).searchParams.get("url") ?? "";
      if (!inner) return { skip: "skip_no_url" };
      if (isTaobaoUrl(inner)) return { skip: "skip_taobao" };
      if (isJdUnionClick(inner)) {
        const signal = hopSignal(ctx);
        if (!signal || ctx.used >= MAX_LANDING_HOPS_PER_POST) return { skip: "failed_resolve" };
        ctx.used += 1;
        try {
          // 解 url= 判宿主后，把 sclick 原链交 resolveWeiboShopLink 走完整三跳
          // （shop.sc.weibo.com 302 → jdc → jda → 京东落地）；中间链不落库
          const resolved = await resolveWeiboShopLink(sclickUrl, {
            ...(ctx.deps.fetchText ? { fetchText: ctx.fetchText } : {}),
            ...(ctx.deps.fetchNoRedirect ? { fetchNoRedirect: ctx.fetchNoRedirect } : {}),
            signal,
          });
          if (!resolved.ok) return { skip: "failed_resolve" };
          return classifyActiveOnly(resolved.landing);
        } catch {
          return { skip: "failed_resolve" };
        }
      }
      current = inner.trim();
      continue;
    }
    break;
  }
  if (isTaobaoUrl(current)) return { skip: "skip_taobao" };
  if (isTcnUrl(current)) {
    const signal = hopSignal(ctx, SHORTLINK_TIMEOUT_MS);
    if (!signal || ctx.used >= MAX_LANDING_HOPS_PER_POST) return { skip: "failed_resolve" };
    ctx.used += 1;
    try {
      const landed = ctx.deps.resolve
        ? await ctx.deps.resolve(current, signal)
        : await defaultResolve(ctx.fetchNoRedirect, current, signal);
      if (!landed) return { skip: "failed_resolve" };
      current = landed;
    } catch {
      return { skip: "failed_resolve" };
    }
  }
  return classifyActiveOnly(current);
}

function emptyStats(): WeiboPostResolveStats {
  return {
    permalinks: 0,
    ssrOk: 0,
    ssrFailed: 0,
    candidates: 0,
    active: 0,
    failed_resolve: 0,
    skip_sku: 0,
    skip_taobao: 0,
    skip_no_url: 0,
    skip_other: 0,
  };
}

/**
 * 解析微博正文 permalink 列表 → Map<active 京东落地 URL, weibo.com permalink> 与拆分计数。
 * 任何单条失败/超时都不抛出；与 ingest 8s 预算共享 deadline（本模块默认顶 5s）。
 */
export async function resolveWeiboPostCandidates(
  links: readonly string[],
  deps: WeiboPostDeps = {}
): Promise<WeiboPostResolveResult> {
  const landings = new Map<string, string>();
  const stats = emptyStats();
  const deadline = deps.deadline ?? Date.now() + Math.max(50, deps.budgetMs ?? INGEST_BUDGET_MS);
  const overallSignal = deps.signal ?? AbortSignal.timeout(Math.max(50, deadline - Date.now()));
  if (overallSignal.aborted || Date.now() >= deadline) return { landings, stats };

  const fetchText = deps.fetchText ?? defaultFetchText;
  const fetchNoRedirect = deps.fetchNoRedirect ?? defaultFetchNoRedirect;
  const ctx: HopContext = {
    deps,
    fetchText,
    fetchNoRedirect,
    signal: overallSignal,
    deadline,
    used: 0,
  };

  const seenPost = new Set<string>();
  for (const raw of links ?? []) {
    if (stats.permalinks >= MAX_PERMALINKS || overallSignal.aborted || Date.now() >= deadline) {
      break;
    }
    const parsed = parseWeiboPost(raw);
    if (!parsed) continue;
    const dedupeKey = stripTrackingParams(parsed.canonical);
    if (seenPost.has(dedupeKey)) continue;
    seenPost.add(dedupeKey);
    stats.permalinks += 1;

    // m.weibo.cn/detail 仍作为抓取源；weibo.com/<uid>/<bid> 直抓（蜘蛛 UA 放行）
    const ssrUrl = parsed.canonical;
    const signal = hopSignal(ctx);
    if (!signal) {
      stats.ssrFailed += 1;
      stats.failed_resolve += 1;
      continue;
    }
    let payload: SsrPayload | null = null;
    try {
      const res = await fetchText(ssrUrl, {
        headers: { "User-Agent": SPIDER_UA },
        signal,
      });
      if (res.status === 200 && res.text) payload = parseSsrHtml(res.text);
    } catch {
      payload = null;
    }
    if (!payload) {
      stats.ssrFailed += 1;
      stats.failed_resolve += 1;
      continue;
    }
    stats.ssrOk += 1;
    // detail 源取到 uid/bid 后归一化为 https://weibo.com/<uid>/<bid>；否则不能作 raw_url
    const uid = payload.uid;
    let permalink: string;
    if (parsed.form === "detail") {
      const bid = payload.bid ?? parsed.bid;
      if (!uid || !bid) {
        stats.skip_no_url += 1;
        continue;
      }
      permalink = `https://weibo.com/${uid}/${bid}`;
    } else {
      permalink = parsed.canonical;
    }

    const decodedText = decodeHtmlOnce(payload.text);
    const rawCandidates = [
      ...extractInboundUrls(decodedText, MAX_SCAN_URLS),
      ...anchorHrefsOf(decodedText),
    ];
    const seenCandidate = new Set<string>();
    const isRelevant = (url: string) =>
      isSinaurl(url) || isSclick(url) || isTcnUrl(url) || isJdUnionClick(url) || isTaobaoUrl(url);
    const candidates: string[] = [];
    const rest: string[] = [];
    for (const candidate of rawCandidates) {
      const key = stripTrackingParams(candidate);
      if (!key || seenCandidate.has(key)) continue;
      seenCandidate.add(key);
      if (isRelevant(candidate)) candidates.push(candidate);
      else rest.push(candidate);
    }
    candidates.push(...rest);
    candidates.length = Math.min(candidates.length, MAX_CANDIDATES_PER_POST);
    if (candidates.length === 0) {
      stats.skip_no_url += 1;
      continue;
    }

    const postCtx: HopContext = { ...ctx, used: 0 };
    for (const candidate of candidates) {
      if (postCtx.signal.aborted || Date.now() >= postCtx.deadline) break;
      stats.candidates += 1;
      const outcome = await expandCandidate(candidate, postCtx);
      if ("active" in outcome) {
        const key = stripTrackingParams(outcome.active);
        if (
          key &&
          !landings.has(outcome.active) &&
          ![...landings.keys()].some((l) => stripTrackingParams(l) === key)
        ) {
          landings.set(outcome.active, permalink);
          stats.active += 1;
        }
      } else {
        stats[outcome.skip] += 1;
      }
    }
  }
  return { landings, stats };
}
