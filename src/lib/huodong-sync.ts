/**
 * 大促活动自动同步（年货节 / 618 / 双十一 / 双十二 / 元旦等会场）→ activities 表（/huodong）。
 *
 * 三条彼此隔离的来源（单平台失败只记 skipped reason，不拖垮其他平台与调用方）：
 * - 京东：jd.union.open.activity.query（360buy_param_json 为 {activityReq:{pageIndex:1,pageSize:20,poolId}}，
 *   poolId 由 HUODONG_SYNC_JD_POOL_IDS 配置，默认 1=营销日历热门会场 2=热门榜单），
 *   逐活动用 jd.union.open.promotion.common.get（subUnionId=huodong_sync 归因位，只传 pid
 *   会 2001215，与 official-rank 同路）把 urlPC/urlM 转成我方推广链；拿不到推广链整条跳过。
 * - 拼多多：pdd.ddk.rp.prom.url.generate（p_id_list=[pid] JSON 数组 + channel_type=-1 活动列表，
 *   返回一条会场推广链（url/short_url/mobile_url），接口报错或字段缺失整平台记 skipped。
 * - 淘宝：TB_ACTIVITY_URLS 人工配置（"标题|URL"，换行或分号分隔），把 url 拼进合成正文
 *   调 convertTbLinks 复用两阶段万能转链，只取成功转出 s.click/uland 的条目。
 *
 * 京东三类补充来源（2026-12-31 生产实测）：
 * - 京享红包：poolId=11（默认池扩为 1,2,11）；非大促期网关返回业务 code=1002003「未查询到数据」，
 *   视为空列表成功（不进 skipped、不报错）；大促期返回形态与 pool 1/2 同，走同一转链链路。
 * - 超补爆品：jd.union.open.goods.jingfen.query（请求体键是 goodsReq），eliteId=12254，
 *   复用 official-rank.ts 的 buildJdJingfenParams/parseJdOfficialRank，逐条 promotion.common.get 转链。
 * - 奖励活动人工链接：JD_ACTIVITY_URLS（同 TB_ACTIVITY_URLS 格式）；jd.union.open.activity.bonus.query
 *   生产实测 code=403（无访问权限，需申请）本轮不接。
 *
 * 落库 upsert：key 冲突时只更新 title/url/content/start_at/end_at，**绝不更新 is_active
 * 与 official**（后台手动下架不被同步复活）；official 恒为 1；platform 写「京东/拼多多/淘宝」
 * 保证 /huodong 的 PLATFORM_KEYWORDS 分类命中。时间格式与现库一致（format.ts 的 stamp）。
 *
 * 本模块可注入 transport/config/db 便于单测离线复放与 node 直跑脚本；节流状态挂 globalThis
 * （manual 规则 no-module-level-mutable-cache，禁止模块级 let 可变缓存）。
 * DB 依赖注入（HuodongSyncDbDeps：one + transaction）：**本模块顶部不 import ./db.ts** ——
 * db.ts 内部有扩展名省略 import，Next 打包器能解析、node --experimental-strip-types 直跑 ESM
 * 解析不了；node 脚本必须显式传 opts.deps.db，缺省且 apply=true 时才懒加载 ./db.ts（Next 路径）。
 * 安全边界同 official-rank.ts：
 * 凭据只来自既有 read*UnionConfig；错误文案脱敏、绝不回显密钥与完整推广链接。
 */
import crypto from "node:crypto";

import { allowedExternalUrl } from "./allowlist.ts";
import { parseStamp, stamp } from "./format.ts";
import { tryLock } from "./lock.ts";
import {
  buildPromotionParams,
  createFetchTransport,
  formatJdTimestamp,
  parseClickUrl,
  readJdUnionConfig,
  signParams,
  type JdUnionConfig,
  type Signer,
  type Transport,
} from "./jd-union.ts";
import { buildJdJingfenParams, parseJdOfficialRank } from "./official-rank.ts";
import {
  buildPddCustomParameters,
  buildPddParams,
  readPddUnionConfig,
  type PddUnionConfig,
} from "./pdd-union.ts";
import { convertTbLinks, readTbUnionConfig, type TbDeps, type TbUnionConfig } from "./tb-union.ts";

export type HuodongPlatform = "jd" | "pdd" | "tb";

export type HuodongPlanItem = {
  platform: HuodongPlatform;
  /** 「京东」/「拼多多」/「淘宝」：/huodong 的 PLATFORM_KEYWORDS 依赖这些中文名命中 */
  platformName: string;
  key: string;
  title: string;
  url: string;
  content: string;
  startAt: string;
  endAt: string;
};

export type HuodongPlatformResult = {
  fetched: number;
  converted: number;
  upserted: number;
  skipped: string[];
};

export type HuodongSyncResult = {
  ranAt: string;
  applied: boolean;
  /** tryLock 未抢到（重叠触发）时为 true：本轮没跑，仅占位返回 */
  throttled?: boolean | undefined;
  plan: HuodongPlanItem[];
  jd: HuodongPlatformResult;
  pdd: HuodongPlatformResult;
  tb: HuodongPlatformResult;
};

/**
 * 注入式 DB 依赖（给 node 直跑脚本用）：
 * - `one(sql, params?)`：执行一条 SQL 并返回首行。**必须能执行写语句**：INSERT/UPSERT 等
 *   不返回数据的语句要立即执行并返回 undefined（better-sqlite3 直接 .get 会抛
 *   "This statement does not return data"，请用 statement.reader 区分或 try/catch 回退 .run()）。
 *   实现可以是同步（better-sqlite3）或异步（返回 Promise），本模块两种都兼容。
 * - `transaction(fn)`：把 fn 的全部执行包进一个事务（BEGIN/COMMIT，异常回滚）；fn 必须同步完成，
 *   不得返回 Promise。注入路径要求 one 在 fn 内同步执行（better-sqlite3 天然满足），整批才严格同事务。
 */
export type HuodongSyncDbDeps = {
  one: (sql: string, params?: unknown[]) => unknown;
  transaction: <T>(fn: () => T) => T;
};

/** 内部宽化：one/transaction 允许同步或异步实现（注入脚本用同步 better-sqlite3，懒加载走 db.ts async） */
type HuodongSyncDb = {
  one: (sql: string, params?: unknown[]) => unknown;
  transaction: <T>(fn: () => T) => T | Promise<T>;
};

export type HuodongSyncDeps = {
  nowMs?: number | undefined;
  /** 显式注入 DB（node 直跑脚本必传）；缺省且 apply=true 时才懒加载 ./db.ts（见 resolveHuodongSyncDb） */
  db?: HuodongSyncDbDeps | undefined;
  jd?:
    | {
        config?: JdUnionConfig | null | undefined;
        transport?: Transport | undefined;
        signer?: Signer | undefined;
      }
    | undefined;
  pdd?:
    | {
        config?: PddUnionConfig | null | undefined;
        transport?: Transport | undefined;
        signer?: ((params: Record<string, string>, secret: string) => string) | undefined;
      }
    | undefined;
  tb?: (TbDeps & { config?: TbUnionConfig | null | undefined }) | undefined;
};

const PLATFORM_NAMES: Record<HuodongPlatform, string> = {
  jd: "京东",
  tb: "淘宝",
  pdd: "拼多多",
};

const PLATFORM_COLORS: Record<HuodongPlatform, string> = {
  jd: "#e31d17",
  tb: "#ff4f00",
  pdd: "#e02e24",
};

const JD_HUODONG_SUB_UNION_ID = "huodong_sync";
/** jd.union.open.activity.query 响应 tag 枚举（官方文档）：1大促活动 2佣金提升 3常规活动 */
const JD_ACTIVITY_TAG_NAMES: Record<string, string> = {
  "1": "大促活动",
  "2": "佣金提升",
  "3": "常规活动",
};
const PDD_RP_PROM_METHOD = "pdd.ddk.rp.prom.url.generate";
const PDD_ACTIVITY_CHANNEL_TYPE = -1;
const TB_PROMO_TTL_MS = 7 * 24 * 3_600_000;
const JD_PDD_PROMO_TTL_MS = 24 * 3_600_000;
const DEFAULT_INTERVAL_MIN = 360;
const MIN_INTERVAL_MIN = 15;
/** poolId：1=营销日历热门会场 2=热门榜单 11=京享红包（非大促期返回 1002003，视为空列表） */
const JD_POOL_IDS_DEFAULT = [1, 2, 11];
/** 超补爆品（京喜补贴爆品榜）jingfen eliteId */
const JD_CHAOBU_ELITE_ID = 12254;
const JD_CHAOBU_MAX_DEFAULT = 10;
const JD_CHAOBU_MAX_LIMIT = 50;

const emptyResult = (): HuodongPlatformResult => ({
  fetched: 0,
  converted: 0,
  upserted: 0,
  skipped: [],
});

/** key 规则：auto-huodong:tb:<sha1(url) 前 16 位>（对原始配置 URL 计算，转链目标可变而 key 稳定） */
export function huodongTbKey(url: string): string {
  return `auto-huodong:tb:${crypto.createHash("sha1").update(url, "utf8").digest("hex").slice(0, 16)}`;
}

/** key 规则：auto-huodong:jd-man:<sha1(url) 前 16 位>（JD_ACTIVITY_URLS 人工链接，口径同 huodongTbKey） */
export function huodongJdManKey(url: string): string {
  return `auto-huodong:jd-man:${crypto.createHash("sha1").update(url, "utf8").digest("hex").slice(0, 16)}`;
}

/* ---------------- env（全部服务端读取，禁止 NEXT_PUBLIC_） ---------------- */

export function huodongSyncEnabled(): boolean {
  const value = process.env.HUODONG_SYNC_ENABLED;
  return typeof value === "string" && value.trim() === "1";
}

/** 默认 360 分钟；非法（非数字）回退默认；最小 15（不足按 15 收口） */
export function huodongSyncIntervalMinutes(): number {
  const raw = (process.env.HUODONG_SYNC_INTERVAL_MIN ?? "").trim();
  const fallback = DEFAULT_INTERVAL_MIN;
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(MIN_INTERVAL_MIN, Math.floor(parsed));
}

/**
 * 默认 "1,2,11"：1=营销日历热门会场 2=热门榜单 11=京享红包；非法 token 忽略，全非法回退默认
 */
export function huodongJdPoolIds(): number[] {
  const raw = (process.env.HUODONG_SYNC_JD_POOL_IDS ?? "").trim() || "1,2,11";
  const ids = raw
    .split(/[,\s，、]+/)
    .map((token) => Number(token.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
  const unique = [...new Set(ids)];
  return unique.length ? unique : [...JD_POOL_IDS_DEFAULT];
}

/**
 * TB_ACTIVITY_URLS：条目用换行或分号分隔，每条 "标题|URL"（URL 必须是 http(s)）。
 * 缺标题用「淘宝·官方活动」+序号兜底；非法 URL 条目直接丢弃。
 */
export function parseTbActivityUrls(raw: string): { title: string; url: string }[] {
  const entries = String(raw ?? "")
    .split(/[\n\r;；]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const valid: { title: string; url: string }[] = [];
  for (const entry of entries) {
    const sep = entry.indexOf("|");
    const title = sep >= 0 ? entry.slice(0, sep).trim() : "";
    const url = (sep >= 0 ? entry.slice(sep + 1) : entry).trim();
    let ok = false;
    try {
      const parsed = new URL(url);
      ok =
        (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    valid.push({ title, url });
  }
  return valid.map((entry, index) => ({
    title: entry.title || `淘宝·官方活动${index + 1}`,
    url: entry.url,
  }));
}

/**
 * JD_ACTIVITY_URLS：人工从京东联盟后台「奖励活动推广」等页面复制的活动链接。
 * 与 parseTbActivityUrls 完全同构：条目用换行或分号分隔，每条 "标题|URL"（URL 必须是 http(s)）；
 * 缺标题用「京东·官方活动」+序号兜底；非法 URL 条目直接丢弃。
 */
export function parseJdActivityUrls(raw: string): { title: string; url: string }[] {
  const entries = String(raw ?? "")
    .split(/[\n\r;；]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const valid: { title: string; url: string }[] = [];
  for (const entry of entries) {
    const sep = entry.indexOf("|");
    const title = sep >= 0 ? entry.slice(0, sep).trim() : "";
    const url = (sep >= 0 ? entry.slice(sep + 1) : entry).trim();
    let ok = false;
    try {
      const parsed = new URL(url);
      ok =
        (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    valid.push({ title, url });
  }
  return valid.map((entry, index) => ({
    title: entry.title || `京东·官方活动${index + 1}`,
    url: entry.url,
  }));
}

/**
 * HUODONG_SYNC_JD_CHAOBU_MAX：超补爆品（jingfen eliteId=12254）单轮采集开关兼条数上限。
 * 默认 10；非法（非数字）回退默认；clamp 到 0..50（0=关闭超补爆品采集）；
 * >0 时同时作为单轮最多采集条数上限：jingfen 候选按佣金比例降序，只取前 N 条逐条转链。
 */
export function huodongJdChaobuMax(): number {
  const raw = (process.env.HUODONG_SYNC_JD_CHAOBU_MAX ?? "").trim();
  if (!raw) return JD_CHAOBU_MAX_DEFAULT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return JD_CHAOBU_MAX_DEFAULT;
  return Math.min(JD_CHAOBU_MAX_LIMIT, Math.max(0, Math.floor(parsed)));
}

/* ---------------- 通用小工具 ---------------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 清理控制字符与 HTML 标签（活动标题/利益点来自上游接口） */
function cleanInlineText(raw: string): string {
  return raw
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 推广链统一校验：https + 无 userinfo + 默认端口 + 白名单域名（/go 同口径） */
function validatePromoHttps(raw: string): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  if (!allowedExternalUrl(raw)) return null;
  return raw;
}

function validateJdPromoUrl(raw: string): string | null {
  const valid = validatePromoHttps(raw);
  if (!valid) return null;
  try {
    const host = new URL(valid).hostname.toLowerCase();
    if (host !== "union-click.jd.com" && host !== "u.jd.com" && host !== "3.cn") return null;
  } catch {
    return null;
  }
  return valid;
}

function isTbPromoTarget(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return (
      host === "s.click.taobao.com" ||
      host === "uland.taobao.com" ||
      host.endsWith(".uland.taobao.com")
    );
  } catch {
    return false;
  }
}

/** 上游活动起止的宽松解析：unix 秒/毫秒、ISO、东八区 "yyyy-MM-dd HH:mm:ss"；解析不出返回 null */
function parseActivityTime(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : stamp(date);
  }
  if (typeof value === "string" && value.trim()) {
    const raw = value.trim();
    const date = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? new Date(`${raw.replace(" ", "T")}+08:00`)
      : new Date(raw);
    return Number.isNaN(date.getTime()) ? null : stamp(date);
  }
  return null;
}

/** 错误文案脱敏：k=v 形态的凭据参数整体替换为 ***，再截断（与 collectOfficialRank 同口径） */
function safeReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(
      /(app_secret|app_key|secret|sign|pid|client_id|client_secret|access_token|session)=[^&\s]+/gi,
      "$1=***"
    )
    .slice(0, 160);
}

function buildHuodongContent(
  platformName: string,
  title: string,
  extra: readonly string[],
  nowMs: number
): string {
  const lines: string[] = [cleanInlineText(title) || `${platformName}官方活动`];
  for (const line of extra) {
    const clean = cleanInlineText(line);
    if (clean) lines.push(clean);
  }
  lines.push(`活动数据来自${platformName}官方接口，更新于 ${stamp(new Date(nowMs))}`);
  lines.push("含推广链接：通过本站链接下单，本站可能获得联盟佣金；活动与价格以平台页面为准。");
  return lines.join("\n");
}

function buildPlanItem(
  platform: HuodongPlatform,
  key: string,
  title: string,
  url: string,
  content: string,
  startAt: string,
  endAt: string
): HuodongPlanItem {
  return {
    platform,
    platformName: PLATFORM_NAMES[platform],
    key,
    title,
    url,
    content,
    startAt,
    endAt,
  };
}

/* ---------------- 京东 ---------------- */

/**
 * 京东活动查询（union.jd.com/openplatform/api/12667）请求体：
 * 业务参数必须包在 `activityReq` 里（不是顶层也不是 pagination 对象），
 * 分页字段是 `pageIndex`（不是 page）；poolId：1=营销日历热门会场 2=营销日历热门榜单 6=PC站长端官方活动；
 * activeDate（yyyyMMdd）可选，不传不限日期。响应 data[] 主字段：id/title/tag(1大促/2佣金提升/3常规)/
 * advantage(利益点)/content/urlPC/urlM/startTime/endTime(毫秒)/actStatus/platformType。
 */
export function buildJdActivityQueryParams(
  config: Pick<JdUnionConfig, "appKey" | "appSecret">,
  poolId: number,
  opts: {
    timestamp?: string | undefined;
    signer?: Signer | undefined;
  } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    method: "jd.union.open.activity.query",
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatJdTimestamp(Date.now()),
    format: "json",
    v: "1.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({
      activityReq: { pageIndex: 1, pageSize: 20, poolId },
    }),
  };
  const signer = opts.signer ?? signParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

export type JdActivityParseResult = {
  code: number | null;
  message: string;
  items: {
    id: string;
    title: string;
    tag: string;
    benefit: string;
    url: string;
    startAt: string | null;
    endAt: string | null;
  }[];
};

/**
 * 活动查询响应宽松取值：字段名以实际响应为准，id/title/tag/url/利益点都做多别名兜底。
 * queryResult 可能是字符串化 JSON（京东网关常见形态），先还原再取 data 数组。
 */
export function parseJdActivityQuery(payload: unknown): JdActivityParseResult {
  const root = asRecord(payload);
  if (!root) return { code: null, message: "响应不是 JSON 对象", items: [] };
  const wrapperKey = Object.keys(root).find((key) => /responce|response/i.test(key));
  const body = (wrapperKey ? asRecord(root[wrapperKey]) : null) ?? root;
  let queryResult: unknown = body.queryResult ?? body.query_result ?? null;
  if (typeof queryResult === "string") {
    try {
      queryResult = JSON.parse(queryResult) as unknown;
    } catch {
      queryResult = null;
    }
  }
  const record = asRecord(queryResult);
  if (!record) return { code: null, message: "missing queryResult", items: [] };
  const code = num(record.code);
  const message = str(record.message ?? record.msg);
  const data = Array.isArray(record.data) ? record.data : [];
  const items: JdActivityParseResult["items"] = [];
  for (const entry of data) {
    const item = asRecord(entry);
    if (!item) continue;
    // 官方主字段是 id（activityId 为旧别名兜底）
    const id = str(item.id ?? item.activityId ?? item.activity_id);
    const title = cleanInlineText(str(item.title ?? item.activityName ?? item.name));
    const urlRaw = str(item.urlPC ?? item.url_pc ?? item.urlM ?? item.url_m ?? item.url);
    let url = "";
    try {
      const candidate = urlRaw.startsWith("//") ? `https:${urlRaw}` : urlRaw;
      const parsed = new URL(candidate);
      if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname) {
        url =
          parsed.protocol === "http:"
            ? `https://${parsed.host}${parsed.pathname}${parsed.search}`
            : parsed.href;
      }
    } catch {
      url = "";
    }
    if (!id || !title || !url) continue;
    // tag 官方是枚举字符串：1大促 / 2佣金提升 / 3常规；转成可读文案（未知值原样透出）
    const tagRaw = str(item.tag ?? item.tagName ?? item.tag_name);
    const tag =
      JD_ACTIVITY_TAG_NAMES[tagRaw] ??
      (Array.isArray(item.tagList)
        ? item.tagList
            .map((entry2) => str(asRecord(entry2)?.name ?? entry2))
            .filter(Boolean)
            .join(" ")
        : tagRaw);
    // 利益点官方主字段是 advantage（旧别名兜底）
    const benefit = cleanInlineText(
      str(
        item.advantage ??
          item.activityPromo ??
          item.activity_promo ??
          item.subsidyInfo ??
          item.promoInfo ??
          item.benefit ??
          item.interestPoint
      )
    );
    items.push({
      id,
      title,
      tag,
      benefit,
      url,
      // 官方 startTime/endTime 为毫秒时间戳（startDate 等为旧别名兜底）
      startAt: parseActivityTime(item.startTime ?? item.startDate ?? item.start_time) ?? null,
      endAt: parseActivityTime(item.endTime ?? item.endDate ?? item.end_time) ?? null,
    });
  }
  return { code, message, items };
}

async function jdFormRequest(
  config: JdUnionConfig,
  transport: Transport,
  params: Record<string, string>
): Promise<unknown> {
  const res = await transport({
    url: config.apiUrl,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(Math.max(1_000, config.timeoutMs)),
  });
  if (res.status !== 200) throw new Error(`jd http ${res.status}`);
  if (!res.text) throw new Error("jd empty response");
  try {
    return JSON.parse(res.text) as unknown;
  } catch {
    throw new Error("jd invalid json");
  }
}

async function collectJdHuodong(
  nowMs: number,
  deps: HuodongSyncDeps["jd"]
): Promise<{ items: HuodongPlanItem[]; fetched: number; converted: number; skipped: string[] }> {
  const config = deps?.config !== undefined ? deps.config : readJdUnionConfig();
  if (!config) {
    return { items: [], fetched: 0, converted: 0, skipped: ["jd_union_not_configured"] };
  }
  const transport = deps?.transport ?? createFetchTransport();
  const signer = deps?.signer ?? signParams;
  const timestamp = formatJdTimestamp(nowMs);
  const items: HuodongPlanItem[] = [];
  const skipped: string[] = [];
  let fetched = 0;
  let converted = 0;
  for (const poolId of huodongJdPoolIds()) {
    let parsed: JdActivityParseResult;
    try {
      const payload = await jdFormRequest(
        config,
        transport,
        buildJdActivityQueryParams(config, poolId, { timestamp, signer })
      );
      parsed = parseJdActivityQuery(payload);
    } catch (err) {
      skipped.push(`pool_${poolId}:${safeReason(err)}`);
      continue;
    }
    if (parsed.code !== 200) {
      // poolId=11 京享红包非大促期常态：业务 code=1002003「未查询到数据」视为空列表成功，
      // 不进 skipped、不报错，直接进入下一个 pool
      if (parsed.code === 1002003) continue;
      skipped.push(
        `pool_${poolId}:code_${parsed.code ?? "null"}:${parsed.message || "未知错误"}`.slice(0, 160)
      );
      continue;
    }
    for (const activity of parsed.items) {
      fetched++;
      let clickUrl: string | null = null;
      try {
        const promoPayload = await jdFormRequest(
          config,
          transport,
          buildPromotionParams(config, activity.url, {
            timestamp,
            signer,
            subUnionId: JD_HUODONG_SUB_UNION_ID,
          })
        );
        clickUrl = validateJdPromoUrl(parseClickUrl(JSON.stringify(promoPayload)) ?? "");
      } catch {
        clickUrl = null;
      }
      // 拿不到我方推广链的活动整条跳过不落库（/go 无法结算的白链不进 activities）
      if (!clickUrl) {
        skipped.push(`jd_no_promo:${activity.id}`.slice(0, 160));
        continue;
      }
      converted++;
      items.push(
        buildPlanItem(
          "jd",
          `auto-huodong:jd:${activity.id}`,
          activity.title,
          clickUrl,
          buildHuodongContent(
            PLATFORM_NAMES.jd,
            activity.title,
            [
              activity.tag ? `活动标签：${activity.tag}` : "",
              activity.benefit ? `利益点：${activity.benefit}` : "",
            ],
            nowMs
          ),
          activity.startAt ?? stamp(new Date(nowMs)),
          activity.endAt ?? stamp(new Date(nowMs + JD_PDD_PROMO_TTL_MS))
        )
      );
    }
  }

  /* --- 超补爆品（jd.union.open.goods.jingfen.query，eliteId=12254，请求体键 goodsReq） ---
   * 复用 official-rank 的 buildJdJingfenParams/parseJdOfficialRank；服务端已按佣金比例降序。
   * 2026-12-31 官方热榜改版口径：价格可见、佣金比例不外显（title/content 不得出现佣金字样）。 */
  if (huodongJdChaobuMax() > 0) {
    let rank: ReturnType<typeof parseJdOfficialRank> | null = null;
    try {
      const payload = await jdFormRequest(
        config,
        transport,
        buildJdJingfenParams(config, {
          eliteId: JD_CHAOBU_ELITE_ID,
          pageSize: 20,
          timestamp,
          signer,
        })
      );
      rank = parseJdOfficialRank(payload);
    } catch (err) {
      skipped.push(`chaobu:${safeReason(err)}`.slice(0, 160));
    }
    if (rank && rank.code !== 200) {
      skipped.push(
        `chaobu:code_${rank.code ?? "null"}:${rank.message || "未知错误"}`.slice(0, 160)
      );
    } else if (rank) {
      // max 既是开关也是上限：候选已按佣金比例降序，只取前 N 条逐条转链
      for (const item of rank.items.slice(0, huodongJdChaobuMax())) {
        // parseJdOfficialRank 已丢掉 skuName/materialUrl 缺失的行；到达这里即有效候选
        fetched++;
        let clickUrl: string | null = null;
        try {
          const promoPayload = await jdFormRequest(
            config,
            transport,
            buildPromotionParams(config, item.materialUrl, {
              timestamp,
              signer,
              subUnionId: JD_HUODONG_SUB_UNION_ID,
            })
          );
          clickUrl = validateJdPromoUrl(parseClickUrl(JSON.stringify(promoPayload)) ?? "");
        } catch {
          clickUrl = null;
        }
        if (!clickUrl) {
          skipped.push(`chaobu_no_promo:${item.key}`.slice(0, 160));
          continue;
        }
        converted++;
        // itemId（parseJdOfficialRank 的 key，缺失时回退 materialUrl）→ 缺失条目用 sha1(materialUrl) 前 16 位
        const itemId = item.key !== item.materialUrl ? item.key : "";
        const key = `auto-huodong:jd-chao:${
          itemId ||
          crypto.createHash("sha1").update(item.materialUrl, "utf8").digest("hex").slice(0, 16)
        }`;
        const rawTitle = cleanInlineText(`京东超补爆品｜${item.title}`);
        const title = rawTitle.length > 60 ? `${rawTitle.slice(0, 59)}…` : rawTitle;
        // 利益点行：优先券后价，否则补贴价；两者皆缺省略该行（佣金不外显）
        const benefit =
          item.couponPrice !== null
            ? `券后价 ¥${item.couponPrice}`
            : item.price !== null
              ? `补贴价 ¥${item.price}`
              : "";
        items.push(
          buildPlanItem(
            "jd",
            key,
            title,
            clickUrl,
            buildHuodongContent(PLATFORM_NAMES.jd, title, [benefit], nowMs),
            stamp(new Date(nowMs)),
            stamp(new Date(nowMs + JD_PDD_PROMO_TTL_MS))
          )
        );
      }
    }
  }

  /* --- 奖励活动人工链接（JD_ACTIVITY_URLS，与 TB_ACTIVITY_URLS 同格式） ---
   * bonus.query 生产实测 code=403（需申请权限）不接，改走人工链接通道。 */
  const jdManEntries = parseJdActivityUrls(process.env.JD_ACTIVITY_URLS ?? "");
  if (jdManEntries.length) {
    fetched += jdManEntries.length;
    for (const entry of jdManEntries) {
      let clickUrl: string | null = null;
      try {
        const promoPayload = await jdFormRequest(
          config,
          transport,
          buildPromotionParams(config, entry.url, {
            timestamp,
            signer,
            subUnionId: JD_HUODONG_SUB_UNION_ID,
          })
        );
        clickUrl = validateJdPromoUrl(parseClickUrl(JSON.stringify(promoPayload)) ?? "");
      } catch {
        clickUrl = null;
      }
      if (!clickUrl) {
        skipped.push(`jd_man_no_promo:${entry.title}`.slice(0, 160));
        continue;
      }
      converted++;
      items.push(
        buildPlanItem(
          "jd",
          huodongJdManKey(entry.url),
          entry.title,
          clickUrl,
          buildHuodongContent(PLATFORM_NAMES.jd, entry.title, [], nowMs),
          stamp(new Date(nowMs)),
          stamp(new Date(nowMs + TB_PROMO_TTL_MS))
        )
      );
    }
  }
  return { items, fetched, converted, skipped };
}

/* ---------------- 拼多多 ---------------- */

/** 响应里宽松找 url/short_url/mobile_url（含一层容器，如 rp_prom_info） */
function findPddPromoUrl(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPddPromoUrl(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  for (const key of ["url", "short_url", "mobile_url"]) {
    const candidate = str(record[key]);
    if (/^https?:\/\//i.test(candidate)) return candidate;
  }
  for (const child of Object.values(record)) {
    const hit = findPddPromoUrl(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * pdd.ddk.rp.prom.url.generate 响应取链（open.pinduoduo.com 官方结构）：
 * 主路径 `rp_promotion_url_generate_response.url_list[]`，每项含
 * url / short_url / mobile_url / mobile_short_url；channel_type=-1（活动列表）场景
 * 资源位在 `resource_list[]`（desc/url）。均未命中时回落到宽松深搜兜底。
 */
function pickPddPromoUrl(payload: unknown): string | null {
  const root = asRecord(payload);
  const wrapperKey = Object.keys(root ?? {}).find((key) => key !== "error_response");
  const body =
    asRecord(root?.rp_promotion_url_generate_response) ??
    (wrapperKey ? asRecord(root?.[wrapperKey]) : null);
  const urlList = Array.isArray(body?.url_list) ? body.url_list : [];
  for (const entry of urlList) {
    const record = asRecord(entry);
    if (!record) continue;
    for (const key of ["url", "short_url", "mobile_url", "mobile_short_url"]) {
      const candidate = str(record[key]);
      if (/^https?:\/\//i.test(candidate)) return candidate;
    }
  }
  const resourceList = Array.isArray(body?.resource_list) ? body.resource_list : [];
  for (const entry of resourceList) {
    const candidate = str(asRecord(entry)?.url);
    if (/^https?:\/\//i.test(candidate)) return candidate;
  }
  return findPddPromoUrl(payload);
}

async function collectPddHuodong(
  nowMs: number,
  deps: HuodongSyncDeps["pdd"]
): Promise<{ items: HuodongPlanItem[]; fetched: number; converted: number; skipped: string[] }> {
  const config = deps?.config !== undefined ? deps.config : readPddUnionConfig();
  if (!config) {
    return { items: [], fetched: 0, converted: 0, skipped: ["pdd_union_not_configured"] };
  }
  const transport = deps?.transport ?? createFetchTransport();
  const channelType = PDD_ACTIVITY_CHANNEL_TYPE;
  // 官方参数契约（open.pinduoduo.com）：p_id_list 为 JSON 数组（长度最大 1，生产 21002 报错根因），
  // 不接受单值 p_id；channel_type=-1（活动列表）合法且必填；generate_short_url 生成短链；
  // custom_parameters 带 uid 备案归因（≤64 字节，复用 pdd-union 既有构造）。
  const params = buildPddParams(
    config,
    PDD_RP_PROM_METHOD,
    {
      p_id_list: JSON.stringify([config.pid]),
      channel_type: String(channelType),
      generate_short_url: "true",
      custom_parameters: buildPddCustomParameters(),
    },
    {
      timestamp: String(Math.floor(nowMs / 1000)),
      ...(deps?.signer ? { signer: deps.signer } : {}),
    }
  );
  let payload: unknown;
  try {
    const res = await transport({
      url: config.apiUrl,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(Math.max(1_000, config.timeoutMs)),
    });
    if (res.status !== 200) throw new Error(`pdd http ${res.status}`);
    if (!res.text) throw new Error("pdd empty response");
    payload = JSON.parse(res.text) as unknown;
  } catch (err) {
    return { items: [], fetched: 0, converted: 0, skipped: [`pdd_request:${safeReason(err)}`] };
  }
  const root = asRecord(payload);
  const error = asRecord(root?.error_response);
  if (error) {
    const code = str(error.error_code ?? error.code);
    const subMsg = str(error.sub_msg ?? error.error_msg ?? error.msg);
    return {
      items: [],
      fetched: 0,
      converted: 0,
      skipped: [`pdd_gateway:${code || "null"}:${subMsg.slice(0, 120)}`],
    };
  }
  const promoRaw = pickPddPromoUrl(payload);
  if (!promoRaw) {
    return { items: [], fetched: 0, converted: 0, skipped: ["pdd_url_missing"] };
  }
  const promoUrl = validatePromoHttps(promoRaw);
  if (!promoUrl) {
    return { items: [], fetched: 0, converted: 0, skipped: ["pdd_url_rejected"] };
  }
  const title = "拼多多·官方活动";
  return {
    items: [
      buildPlanItem(
        "pdd",
        `auto-huodong:pdd:chan${channelType}`,
        title,
        promoUrl,
        buildHuodongContent(PLATFORM_NAMES.pdd, title, [], nowMs),
        stamp(new Date(nowMs)),
        stamp(new Date(nowMs + JD_PDD_PROMO_TTL_MS))
      ),
    ],
    fetched: 1,
    converted: 1,
    skipped: [],
  };
}

/* ---------------- 淘宝 ---------------- */

async function collectTbHuodong(
  nowMs: number,
  deps: HuodongSyncDeps["tb"]
): Promise<{ items: HuodongPlanItem[]; fetched: number; converted: number; skipped: string[] }> {
  const entries = parseTbActivityUrls(process.env.TB_ACTIVITY_URLS ?? "");
  const tbDeps: TbDeps & { config?: TbUnionConfig | null } = deps ?? {};
  const config =
    tbDeps.config !== undefined ? tbDeps.config : readTbUnionConfig({ allowMissingMethod: true });
  if (!entries.length) {
    return { items: [], fetched: 0, converted: 0, skipped: [] };
  }
  if (!config) {
    return {
      items: [],
      fetched: entries.length,
      converted: 0,
      skipped: ["tb_union_not_configured"],
    };
  }
  const items: HuodongPlanItem[] = [];
  const skipped: string[] = [];
  let converted = 0;
  for (const entry of entries) {
    let results: Awaited<ReturnType<typeof convertTbLinks>> = [];
    try {
      // 合成一条只含该活动链接的正文，复用两阶段万能转链（tb.cn 中间页抓取 → 网关批量转链）
      results = await convertTbLinks(`${entry.title}\n${entry.url}`, tbDeps);
    } catch (err) {
      skipped.push(`tb_convert_error:${entry.title}:${safeReason(err)}`.slice(0, 160));
      continue;
    }
    const hit = results.find(
      (result) =>
        result.status === "converted" && result.targetUrl && isTbPromoTarget(result.targetUrl)
    );
    if (!hit?.targetUrl) {
      skipped.push(`tb_no_promo:${entry.title}`.slice(0, 160));
      continue;
    }
    converted++;
    items.push(
      buildPlanItem(
        "tb",
        huodongTbKey(entry.url),
        entry.title,
        hit.targetUrl,
        buildHuodongContent(PLATFORM_NAMES.tb, entry.title, [], nowMs),
        stamp(new Date(nowMs)),
        stamp(new Date(nowMs + TB_PROMO_TTL_MS))
      )
    );
  }
  return { items, fetched: entries.length, converted, skipped };
}

/* ---------------- 落库 / 入口 ---------------- */

const UPSERT_SQL = `INSERT INTO activities
  (key, title, platform, url, color, start_at, end_at, is_active, content, code, official)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1)
  ON CONFLICT(key) DO UPDATE SET
    title = excluded.title,
    url = excluded.url,
    content = excluded.content,
    start_at = excluded.start_at,
    end_at = excluded.end_at`;

/**
 * 注入优先解析 DB：opts.deps.db 显式传入时直接用（node 直跑脚本路径，永不触发下面的懒加载）；
 * 缺省时才 `await import("./db.ts")` —— db.ts 内部有扩展名省略 import（./schema 等），
 * Next 打包器能解析、node ESM 直跑解析不了（Cannot find module '...\src\lib\schema'），
 * 所以脚本路径必须显式传 deps.db。懒加载只在 apply=true 且计划非空时发生，dry-run 零触碰。
 */
async function resolveHuodongSyncDb(deps?: HuodongSyncDeps): Promise<HuodongSyncDb> {
  const injected = deps?.db;
  if (injected) return injected;
  const mod = (await import("./db.ts")) as typeof import("./db.ts");
  return {
    one: (sql, params = []) => mod.one(sql, params as never[]),
    transaction: (fn) => mod.transaction(() => fn()),
  };
}

/**
 * 批量 upsert：key 冲突时只更新 title/url/content/start_at/end_at。
 * **绝不更新 is_active**（后台手动下架不被同步复活）与 official/color（首次插入后保持）。
 * 显式列风格对齐 queries.createActivity；整批包进注入的 transaction。
 * 写语句经 one 执行（注入的同步实现——如 better-sqlite3 `prepare().get` ——在事务回调内立即落库，
 * 整批严格同事务；db.ts 懒加载路径的 one 为 async，语句在回调返回后按 autocommit 逐条执行，
 * 每条 UPSERT 自身原子且 key 幂等，失败重放安全）；返回值统一在事务外 await 收口错误。
 */
export async function upsertHuodongPlan(
  items: readonly HuodongPlanItem[],
  db: HuodongSyncDb
): Promise<void> {
  if (!items.length) return;
  const pending: unknown[] = [];
  await db.transaction(() => {
    for (const item of items) {
      pending.push(
        db.one(UPSERT_SQL, [
          item.key,
          item.title,
          item.platformName,
          item.url,
          PLATFORM_COLORS[item.platform],
          item.startAt,
          item.endAt,
          item.content,
          "",
        ])
      );
    }
  });
  await Promise.all(pending);
}

/**
 * 跑一轮大促活动同步。apply=false（dry-run）只产出计划/统计，零写库、不触碰 db
 * （无论是否传 deps.db）；apply=true 才 upsert 进 activities（deps.db 注入优先，缺省懒加载 ./db.ts）。
 * 三平台彼此隔离，单平台失败记 skipped reason。
 */
export async function runHuodongSyncOnce(
  opts: { apply?: boolean; deps?: HuodongSyncDeps } = {}
): Promise<HuodongSyncResult> {
  const nowMs = opts.deps?.nowMs ?? Date.now();
  const result: HuodongSyncResult = {
    ranAt: stamp(new Date(nowMs)),
    applied: opts.apply === true,
    plan: [],
    jd: emptyResult(),
    pdd: emptyResult(),
    tb: emptyResult(),
  };
  try {
    const jd = await collectJdHuodong(nowMs, opts.deps?.jd);
    result.jd.fetched = jd.fetched;
    result.jd.converted = jd.converted;
    result.jd.skipped = jd.skipped;
    result.plan.push(...jd.items);
  } catch (err) {
    result.jd.skipped.push(`jd_error:${safeReason(err)}`);
  }
  try {
    const pdd = await collectPddHuodong(nowMs, opts.deps?.pdd);
    result.pdd.fetched = pdd.fetched;
    result.pdd.converted = pdd.converted;
    result.pdd.skipped = pdd.skipped;
    result.plan.push(...pdd.items);
  } catch (err) {
    result.pdd.skipped.push(`pdd_error:${safeReason(err)}`);
  }
  try {
    const tb = await collectTbHuodong(nowMs, opts.deps?.tb);
    result.tb.fetched = tb.fetched;
    result.tb.converted = tb.converted;
    result.tb.skipped = tb.skipped;
    result.plan.push(...tb.items);
  } catch (err) {
    result.tb.skipped.push(`tb_error:${safeReason(err)}`);
  }
  if (opts.apply === true && result.plan.length) {
    const db = await resolveHuodongSyncDb(opts.deps);
    await upsertHuodongPlan(result.plan, db);
    for (const item of result.plan) result[item.platform].upserted++;
  }
  return result;
}

/* ---------------- worker 节流入口 ---------------- */

type HuodongSyncState = { lastRunMs?: number };
const globalSyncState = globalThis as unknown as {
  __zhxbHuodongSyncState?: HuodongSyncState;
};

/** 节流标记持久化键：与 official_rank:last_run 同款口径（channels_meta 单行 UPSERT） */
export const HUODONG_SYNC_LAST_RUN_KEY = "huodong_sync:last_run";

/**
 * 与 runOfficialRankIfDue 同口径的节流判定：
 * 1. 进程内缓存命中 → 直接判定（加速层，省一次 DB 读）；
 * 2. 缓存没有（重启/新进程）→ 读 channels_meta 持久标记，读不到才允许跑。
 * HUODONG_SYNC_INTERVAL_MIN 判定口径不变（含失败尝试，防止每轮重打网关）。
 */
async function throttleMarkerSaysSkip(
  nowMs: number,
  intervalMs: number,
  deps?: HuodongSyncDeps
): Promise<boolean> {
  const cached = globalSyncState.__zhxbHuodongSyncState?.lastRunMs ?? 0;
  if (cached) return nowMs - cached < intervalMs;
  try {
    const db = await resolveHuodongSyncDb(deps);
    const row = (await db.one(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
      HUODONG_SYNC_LAST_RUN_KEY,
    ])) as { v?: unknown } | undefined;
    const raw = typeof row?.v === "string" ? row.v : "";
    if (!raw) return false;
    const last = parseStamp(raw);
    const lastMs = last instanceof Date ? last.getTime() : Number.NaN;
    return Number.isFinite(lastMs) && nowMs - lastMs < intervalMs;
  } catch {
    // 读不到标记（无库/表未建）视为可跑，与 official-rank「缺行即跑」一致
    return false;
  }
}

/** 占位结果：tryLock 未抢到时返回，不重跑、不写标记 */
function throttledResult(nowMs: number): HuodongSyncResult {
  return {
    ranAt: stamp(new Date(nowMs)),
    applied: false,
    throttled: true,
    plan: [],
    jd: emptyResult(),
    pdd: emptyResult(),
    tb: emptyResult(),
  };
}

/** worker 主通道每轮末尾调用：未启用或距上次尝试不足间隔立即返回 null（含失败尝试，避免每轮重打网关） */
export async function runHuodongSyncIfDue(
  opts: { apply?: boolean; deps?: HuodongSyncDeps } = {}
): Promise<HuodongSyncResult | null> {
  if (!huodongSyncEnabled()) return null;
  const now = opts.deps?.nowMs ?? Date.now();
  const intervalMs = huodongSyncIntervalMinutes() * 60_000;
  if (await throttleMarkerSaysSkip(now, intervalMs, opts.deps)) return null;
  // 与 runOfficialRank 同款 tryLock：worker 轮与手动触发重叠时后者直接返回 throttled
  const release = tryLock("huodong-sync");
  if (!release) return throttledResult(now);
  // 失败尝试同样计入节流：与 runOfficialRankIfDue 同口径，防止网关故障时每 5 分钟重试
  // 失败尝试同样计入节流：与 runOfficialRankIfDue 同口径，防止网关故障时每 5 分钟重试
  globalSyncState.__zhxbHuodongSyncState = { lastRunMs: now };
  try {
    const result = await runHuodongSyncOnce(opts);
    // dry-run（apply !== true）不写持久标记，与 official_rank:last_run 的 dryRun 口径一致
    if (opts.apply === true) {
      try {
        const db = await resolveHuodongSyncDb(opts.deps);
        await db.one(
          `INSERT INTO channels_meta (k, v) VALUES (?, ?)
           ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
          [HUODONG_SYNC_LAST_RUN_KEY, stamp(new Date(now))]
        );
      } catch {
        // 标记写失败只影响重启后的节流判定，不影响本轮结果
      }
    }
    return result;
  } catch (err) {
    console.warn(JSON.stringify({ event: "huodong_sync_failed", reason: safeReason(err) }));
    return null;
  } finally {
    release();
  }
}
/** 供测试/运维复位节流状态（生产路径不调用） */
export function resetHuodongSyncThrottleForTest(): void {
  delete globalSyncState.__zhxbHuodongSyncState;
}

/** 运维核查：统计 auto-huodong:* 活动行数（db 缺省时懒加载 ./db.ts，node 脚本路径请显式传） */
export async function countAutoHuodongActivities(db?: HuodongSyncDb): Promise<number> {
  const handle = db ?? (await resolveHuodongSyncDb(undefined));
  const row = (await handle.one(
    `SELECT COUNT(*) AS n FROM activities WHERE key LIKE 'auto-huodong:%'`
  )) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}
