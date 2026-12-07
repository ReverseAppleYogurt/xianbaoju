/**
 * 淘宝联盟「物料精选」独立广告位取数（频道页 / 搜索页共用）。
 *
 * 与正文转链不同：物料 item_id 是加密串，无法与正文数字 ID 对应，
 * 所以这里只产出「相关好物 · 广告」候选，绝不声称是正文同款。
 *
 * 安全边界：
 * - 未配置（TB_MATERIAL_ENABLED !== "1" 或 TB_MATERIAL_METHOD 缺失）= 零请求零输出；
 * - 网关必须 https 且过 assertPublicUrl；
 * - promoUrl 必须过 allowedExternalUrl（taobao.com 子域在白名单）；
 * - 签名 / 解析 / 网络异常一律返回 []，不抛错、不阻断页面；
 * - 不 import db，deps 全部可注入，便于离线单测。
 */
import crypto from "node:crypto";

import { allowedExternalUrl } from "./allowlist.ts";
import { cached } from "./cache.ts";
import { createFetchTransport } from "./jd-union.ts";
import type { Transport } from "./jd-union.ts";
import { rateLimit } from "./ratelimit.ts";
import { assertPublicUrl } from "./ssrf.ts";
import { formatTopTimestamp, signTopParams } from "./tb-union.ts";

const DEFAULT_API_URL = "https://eco.taobao.com/router/rest";
const MAX_PICKS = 20;
const RESPONSE_WRAPPERS = [
  "tbk_dg_material_optional_upgrade_response",
  "tbk_dg_material_optional_response",
];

export type TbMaterialConfig = {
  appKey: string;
  appSecret: string;
  adzoneId: string;
  method: string;
  apiUrl: string;
  timeoutMs: number;
  qps: number;
  cacheTtlMs: number;
};

/** 参考 TbDeps：所有外部依赖可注入，默认 transport 只在「已配置」后才会创建。 */
export type TbMaterialDeps = {
  config?: TbMaterialConfig | null | undefined;
  transport?: Transport | undefined;
  cached?: typeof cached | undefined;
  rateLimit?: typeof rateLimit | undefined;
  now?: (() => number) | undefined;
  isAllowed?: ((url: string, extraHosts?: string[]) => URL | null) | undefined;
  signer?: typeof signTopParams | undefined;
};

export type TbMaterialPick = {
  title: string;
  pictUrl: string;
  price: string;
  promoUrl: string;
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

function validApiUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    assertPublicUrl(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * TB_MATERIAL_METHOD 必填、不猜默认方法名：没申请到权限时猜一个只会得到业务错误。
 * 凭据复用 TB_UNION_*，避免广告位再引入一套需要同步的密钥。
 */
export function readTbMaterialConfig(): TbMaterialConfig | null {
  if (env("TB_MATERIAL_ENABLED") !== "1") return null;
  const method = env("TB_MATERIAL_METHOD");
  const appKey = env("TB_UNION_APP_KEY");
  const appSecret = env("TB_UNION_APP_SECRET");
  const adzoneId = env("TB_UNION_ADZONE_ID");
  if (!method || !appKey || !appSecret || !adzoneId) return null;

  const apiUrl = env("TB_UNION_API_URL") || DEFAULT_API_URL;
  if (!validApiUrl(apiUrl)) return null;

  return {
    appKey,
    appSecret,
    adzoneId,
    method,
    apiUrl,
    timeoutMs: envInt("TB_UNION_TIMEOUT_MS", 3_000, 100, 30_000),
    qps: envInt("TB_UNION_QPS", 2, 1, 50),
    cacheTtlMs: envInt("TB_UNION_CACHE_TTL_MS", 600_000, 1_000, 86_400_000),
  };
}

/** 缓存键里的配置指纹：含密钥但只落 sha256 前缀，不把明文密钥写进 key。 */
function configFingerprint(config: TbMaterialConfig): string {
  return crypto
    .createHash("sha256")
    .update(
      [config.appKey, config.appSecret, config.adzoneId, config.method, config.apiUrl].join(
        "\u0001"
      ),
      "utf8"
    )
    .digest("hex")
    .slice(0, 16);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 顶层响应与 wrapper 响应都接：不同权限包返回层级有差异。 */
function findMapData(payload: unknown): unknown[] {
  const record = asRecord(payload);
  if (!record) return [];
  for (const key of RESPONSE_WRAPPERS) {
    const nested = asRecord(record[key]);
    if (!nested) continue;
    const found = findMapData(nested);
    if (found.length) return found;
  }
  const resultList = asRecord(record.result_list);
  if (resultList && Array.isArray(resultList.map_data)) return resultList.map_data;
  if (Array.isArray(record.map_data)) return record.map_data;
  return [];
}

function numericCode(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** code=11（权限不足等）必须判失败，不能把空结果当作成功缓存起来。 */
function hasBusinessError(payload: unknown): boolean {
  const record = asRecord(payload);
  if (!record) return true;
  const candidates: Record<string, unknown>[] = [record];
  for (const key of RESPONSE_WRAPPERS) {
    const nested = asRecord(record[key]);
    if (nested) candidates.push(nested);
  }
  for (const candidate of candidates) {
    if ("error_response" in candidate) return true;
    const code = numericCode(candidate.code) ?? numericCode(candidate.error_code);
    if (code !== null && code !== 0 && code !== 200) return true;
  }
  return false;
}

/** 物料链接常见 `//host/path` 协议相对形式，统一补 https；http 与其它协议直接丢弃。 */
function normalizeHttps(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (!value) return "";
  const candidate = value.startsWith("//") ? `https:${value}` : value;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

function shortText(value: unknown, max: number): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function parsePicks(
  payload: unknown,
  isAllowed: (url: string, extraHosts?: string[]) => URL | null
): TbMaterialPick[] {
  const mapData = findMapData(payload);
  if (!mapData.length) return [];

  const picks: TbMaterialPick[] = [];
  const seen = new Set<string>();
  for (const entry of mapData) {
    const item = asRecord(entry);
    if (!item) continue;
    const basic = asRecord(item.item_basic_info) ?? item;
    const publish = asRecord(item.publish_info) ?? item;

    const title = shortText(basic.title ?? item.title, 120);
    const pictUrl = normalizeHttps(basic.pict_url ?? item.pict_url);
    const price = shortText(basic.zk_final_price ?? item.zk_final_price ?? basic.price, 40);
    // 有券优先；click_url 兜底。两者都经过同一道白名单，不能靠「优惠券」绕过校验。
    const promoUrl = normalizeHttps(
      publish.coupon_share_url ?? item.coupon_share_url ?? publish.click_url ?? item.click_url
    );
    if (!title || !promoUrl) continue;

    const allowed = isAllowed(promoUrl, []);
    if (!allowed || allowed.protocol !== "https:") continue;
    const finalUrl = allowed.href;
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);

    picks.push({ title, pictUrl, price, promoUrl: finalUrl });
    if (picks.length >= MAX_PICKS) break;
  }
  return picks;
}

/**
 * 搜索物料并产出广告候选。任何异常都降级为 []：广告位不能拖慢或阻断页面。
 */
export async function searchTbMaterials(
  keyword: string,
  opts: TbMaterialDeps = {}
): Promise<TbMaterialPick[]> {
  try {
    const q = typeof keyword === "string" ? keyword.trim().slice(0, 80) : "";
    if (!q) return [];

    const config = opts.config !== undefined ? opts.config : readTbMaterialConfig();
    if (!config || !validApiUrl(config.apiUrl)) return [];

    const transport = opts.transport ?? createFetchTransport(fetch);
    const cacheFn = opts.cached ?? cached;
    const limit = opts.rateLimit ?? rateLimit;
    const nowFn = opts.now ?? Date.now;
    const isAllowed = opts.isAllowed ?? allowedExternalUrl;
    const signer = opts.signer ?? signTopParams;

    const qHash = crypto.createHash("sha256").update(q, "utf8").digest("hex").slice(0, 16);
    const cacheKey = `tb-material:${qHash}:${configFingerprint(config)}`;

    return await cacheFn(cacheKey, config.cacheTtlMs, async () => {
      if (!limit("tb-material", config.qps, 1_000).ok) throw new Error("tb material rate limited");

      const params: Record<string, string> = {
        method: config.method,
        app_key: config.appKey,
        timestamp: formatTopTimestamp(nowFn()),
        format: "json",
        v: "2.0",
        sign_method: "md5",
        adzone_id: config.adzoneId,
        q,
      };
      params.sign = signer(params, config.appSecret);

      const res = await transport({
        url: config.apiUrl,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (res.status !== 200 || !res.text) throw new Error("tb material http error");

      const payload = JSON.parse(res.text) as unknown;
      if (hasBusinessError(payload)) throw new Error("tb material api error");
      return parsePicks(payload, isAllowed);
    });
  } catch {
    return [];
  }
}
