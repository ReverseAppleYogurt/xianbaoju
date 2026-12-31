import type { RawItem } from "./fetchers";
import type { Source } from "./types";
import { one, run } from "./db.ts";
import { allowPrivateSourcesForIngest, assertPublicUrlDeep } from "./ssrf.ts";
import { readTextLimited } from "./read-text.ts";
import { parseStamp, stamp } from "./format.ts";
import {
  cnMinute,
  itemToRaw,
  minutesBetween,
  openapiUrl,
  planMinutes,
  shiftMinute,
  type OpenapiPost,
} from "./openapi-parse.ts";

const CURSOR_PREFIX = "openapi_cursor";
const FAIL_PREFIX = "openapi_fail";
const COOLDOWN_PREFIX = "openapi_cooldown_until";
const MAX_FAILS = 5;
/** 上游 429 未给合法 Retry-After 时的默认冷却秒数，以及冷却上限 */
const DEFAULT_RETRY_AFTER_SEC = 60;
const MAX_RETRY_AFTER_SEC = 300;
/**
 * 游标落后超过该分钟数时，直接只拉目标分钟，不再逐分钟补历史。
 * 2026-11-14 根因：回退到遗留全局游标 202611092212 后，每轮补 20 个 11-09 的分钟，
 * 上游持续 403，开发机反复请求同一批历史分钟（cjx8 反馈的「乱请求」）。
 */
const MAX_LOOKBACK_MIN = 180;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36";
const REQUEST_TIMEOUT_MS = 12_000;
/** 单轮最多占用 20s：回补窗口再大也不能把调度器 tick 拖到分钟级 */
const TICK_BUDGET_MS = 20_000;

type Config = {
  limit?: number;
  catchupMax?: number;
  /** 可选：只拉指定分类（文档的 category_id，多个用英文逗号分隔）；留空 = 不限分类 */
  categoryIds?: string;
};

function parseConfig(raw: string): Config {
  try {
    return JSON.parse(raw || "{}") as Config;
  } catch {
    return {};
  }
}

/** 错误信息里若带出 query，抹掉 token，避免写进 source_runs 后在后台可见 */
function scrub(message: string): string {
  return message.replace(/token=[^&\s]+/gi, "token=***");
}

async function readMeta(key: string): Promise<string> {
  const row = await one<{ v: string }>("SELECT v FROM channels_meta WHERE k = ?", [key]);
  return row?.v ?? "";
}

async function writeMeta(key: string, value: string) {
  await run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)", [key, value]);
}

/** 成功 / 跳过之后删除失败计数，避免 channels_meta 被 openapi_fail:* 无限撑大 */
async function clearMeta(key: string) {
  await run("DELETE FROM channels_meta WHERE k = ?", [key]);
}

function cursorKey(sourceId: number): string {
  return sourceId > 0 ? `${CURSOR_PREFIX}:${sourceId}` : CURSOR_PREFIX;
}

function cooldownKey(sourceId: number): string {
  return `${COOLDOWN_PREFIX}:${sourceId}`;
}

/** 带 HTTP 状态码的采集错误：catch 处按状态分类处理（401/403 鉴权、429 限流、其余瞬时失败） */
type OpenapiError = Error & {
  status?: number;
  retryAfterSec?: number;
  permanent?: boolean;
};

/** Retry-After 只认秒数；缺失/非法用默认值，上限 300s */
function parseRetryAfter(raw: string | null): number {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RETRY_AFTER_SEC;
  return Math.min(Math.max(Math.floor(n), 1), MAX_RETRY_AFTER_SEC);
}

async function readCursor(sourceId: number): Promise<string> {
  // 只认本源键。早期全局键 openapi_cursor 是遗留值，可能指向数天前；
  // 回退过去会让每轮反复补同一批历史分钟（cjx8「乱请求」的根因之一）。
  // 没有本源游标时返回空串，planMinutes 只拉当前分钟。
  return readMeta(cursorKey(sourceId));
}

/**
 * 按分钟拉取官方授权接口：
 * - 从游标之后补「连续前缀」（最多 catchupMax 分钟/轮），绝不跳过最老未采的分钟；
 * - 游标落后超过 MAX_LOOKBACK_MIN 分钟：只拉 target 并告警，不再无限补历史；
 * - 中途瞬时失败：保留游标、返回本轮已抓到的条目，下一轮重拉；同一分钟连续失败 5 次才跳过；
 * - 上游 400 只跳过该分钟；若整轮 400 且零数据，视为参数/授权故障并报错，不静默推进；
 * - 上游 401/403 视为鉴权失败：不写失败计数、不推进游标，直接抛错让 source_runs 记录；
 * - 上游 429 按 Retry-After（默认 60s，上限 300s）写 channels_meta 冷却键，冷却期内零请求；
 * - 单轮 20s 预算；未配置令牌时预览/dryRun 零请求，真实源直接报错（不再静默成功）；
 *   preview（source.id=0）不读写游标。
 */
export async function openapiItems(
  source: Source,
  opts: { fetchImpl?: typeof fetch; dryRun?: boolean } = {}
): Promise<RawItem[]> {
  const dryRun = opts.dryRun === true || source.id === 0;
  const token = (process.env.CJX8_OPENAPI_TOKEN ?? "").trim();
  if (!token) {
    // 真实源缺令牌不能静默返回 []：否则 source_runs 记 ok、后台看不出未采集
    if (!dryRun) throw new Error("未配置 CJX8_OPENAPI_TOKEN，官方接口未采集");
    return [];
  }

  const api = new URL(source.url);
  const origin = api.origin;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cfg = parseConfig(source.config);
  const limit = Math.min(Math.max(Number(cfg.limit ?? 50) || 50, 1), 50);
  const catchupMax = Math.min(Math.max(Number(cfg.catchupMax ?? 20) || 20, 1), 60);
  const categoryIds = String(cfg.categoryIds ?? "");

  if (!dryRun) {
    // 429 冷却期：跨进程生效，未到期直接零请求返回
    const untilRaw = await readMeta(cooldownKey(source.id));
    if (untilRaw) {
      const untilMs = parseStamp(untilRaw).getTime();
      if (Number.isFinite(untilMs) && untilMs > Date.now()) {
        console.warn(
          JSON.stringify({ event: "openapi_cooldown", sourceId: source.id, until: untilRaw })
        );
        return [];
      }
      // 已过期的冷却键顺手清掉，避免 channels_meta 残留
      await clearMeta(cooldownKey(source.id));
    }
  }

  const target = shiftMinute(cnMinute(), -1);
  const cursor = dryRun ? "" : await readCursor(source.id);
  let minutes = dryRun ? [target] : planMinutes(cursor, target, catchupMax);
  if (!dryRun) {
    const lookback = minutesBetween(cursor, target);
    if (lookback > MAX_LOOKBACK_MIN) {
      console.warn(
        JSON.stringify({
          event: "openapi_cursor_jump",
          sourceId: source.id,
          cursor,
          target,
          lookback,
        })
      );
      minutes = [target];
    }
  }

  // 入口只做一次 DNS 复查（此时 URL 不带 token）；避免每补一分钟重复解析
  await assertPublicUrlDeep(api.toString(), allowPrivateSourcesForIngest());

  const out: RawItem[] = [];
  let advanced = "";
  let successes = 0;
  let permanentSkipped = 0;
  let transientFailed = false;
  let rateLimited = false;
  let authError: OpenapiError | null = null;
  const deadline = Date.now() + TICK_BUDGET_MS;

  for (const minute of minutes) {
    const remain = deadline - Date.now();
    if (remain <= 0) break;

    let data: unknown[];
    try {
      data = await fetchMinute(
        api,
        token,
        minute,
        fetchImpl,
        Math.max(2_000, Math.min(REQUEST_TIMEOUT_MS, remain)),
        categoryIds
      );
    } catch (err) {
      const e = err as OpenapiError;
      const message = scrub(err instanceof Error ? err.message : String(err));
      if (e.permanent === true) {
        permanentSkipped += 1;
        advanced = minute;
        continue;
      }
      // 401/403：鉴权失败不是「这一分钟的错」，不记失败次数、不跳分钟、不推进游标；
      // 立即中止本轮并抛错写入 source_runs.error，token 恢复后从原游标续采。
      if (e.status === 401 || e.status === 403) {
        if (dryRun) throw new Error(message);
        authError = e;
        break;
      }
      // 429：上游限流，写冷却键后中止本轮（不记失败次数、不推进游标）；恢复后从原游标续采。
      if (e.status === 429) {
        const retryAfterSec = Math.min(
          Math.max(e.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC, 1),
          MAX_RETRY_AFTER_SEC
        );
        if (!dryRun) {
          await writeMeta(
            cooldownKey(source.id),
            stamp(new Date(Date.now() + retryAfterSec * 1000))
          );
        }
        console.warn(
          JSON.stringify({ event: "openapi_rate_limited", sourceId: source.id, retryAfterSec })
        );
        rateLimited = true;
        break;
      }
      if (dryRun) throw new Error(message);

      const failKey = `${FAIL_PREFIX}:${source.id}:${minute}`;
      const fails = Number((await readMeta(failKey)) || 0) + 1;
      await writeMeta(failKey, String(fails));
      if (fails >= MAX_FAILS) {
        // 连续失败达到阈值：跳过该分钟，避免源永久卡死；游标推进后下一轮继续
        console.warn(JSON.stringify({ event: "openapi_minute_skipped", minute, fails }));
        await clearMeta(failKey);
        advanced = minute;
        continue;
      }
      console.warn(
        JSON.stringify({ event: "openapi_partial_fail", minute, fails, error: message })
      );
      transientFailed = true;
      break;
    }

    for (const raw of data.slice(0, limit)) {
      const item = itemToRaw(raw as OpenapiPost, origin);
      if (item) out.push(item);
    }
    successes += 1;
    advanced = minute;
    if (!dryRun) await clearMeta(`${FAIL_PREFIX}:${source.id}:${minute}`);
  }

  // 鉴权失败：优先于其它判定直接抛错，且不写游标（保留本轮之前已成功的临时数据也无意义，
  // 未推进游标意味着下一轮会重拉这几分钟，去重兜底）
  if (authError) {
    const status = authError.status;
    throw new Error(`官方接口鉴权失败（HTTP ${status}）：检查 CJX8_OPENAPI_TOKEN`);
  }
  // 整轮全是 400 且一条都没拿到：参数/授权故障，不能静默把游标推到 target
  // （若中途已转 429 限流，则按限流返回，不误报成 400 轮）
  if (permanentSkipped > 0 && successes === 0 && out.length === 0 && !rateLimited) {
    throw new Error("openapi 整轮 400：检查 minute 参数或授权状态");
  }
  // 瞬时失败（超时/5xx/非 JSON）导致整轮零数据：必须抛错让 ingest 写入 source_runs.error，
  // 否则只写 channels_meta 的 openapi_fail:*、source_runs 记 ok，health 也看不到停滞（2026-11-17 扫描 H1）。
  // 部分成功（successes>0 或已拿到条目）仍照旧返回，不破坏「保留游标下轮重拉」的容错语义。
  if (transientFailed && successes === 0 && out.length === 0) {
    throw new Error("openapi 整轮失败：令牌/网络/上游返回异常，详见 openapi_partial_fail 日志");
  }
  if (!dryRun && advanced) await writeMeta(cursorKey(source.id), advanced);
  return out;
}

async function fetchMinute(
  api: URL,
  token: string,
  minute: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  categoryIds: string
): Promise<unknown[]> {
  let res: Response;
  try {
    res = await fetchImpl(openapiUrl(api, token, minute, categoryIds), {
      headers: { "User-Agent": UA, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(scrub(err instanceof Error ? err.message : String(err)));
  }
  if (res.status === 401) {
    const err = new Error("openapi 未授权：检查 CJX8_OPENAPI_TOKEN") as OpenapiError;
    err.status = 401;
    throw err;
  }
  if (res.status === 403) {
    const err = new Error(
      "官方接口鉴权失败（HTTP 403）：检查 CJX8_OPENAPI_TOKEN 或来源权限"
    ) as OpenapiError;
    err.status = 403;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("官方接口限流（HTTP 429）") as OpenapiError;
    err.status = 429;
    err.retryAfterSec = parseRetryAfter(res.headers.get("retry-after"));
    throw err;
  }
  if (res.status === 400) {
    const err = new Error("openapi 参数错误：minute 超出 7 天窗口或格式非法") as OpenapiError;
    err.status = 400;
    err.permanent = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`openapi HTTP ${res.status}`) as OpenapiError;
    err.status = res.status;
    throw err;
  }

  const text = await readTextLimited(res);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("openapi 返回非 JSON");
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { data?: unknown }).data)
      ? (data as { data: unknown[] }).data
      : null;
  if (!list) throw new Error("openapi 返回结构异常");
  return list;
}
