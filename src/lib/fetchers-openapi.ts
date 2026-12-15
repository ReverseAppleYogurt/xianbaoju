import type { RawItem } from "./fetchers";
import type { Source } from "./types";
import { one, run } from "./db.ts";
import { allowPrivateSourcesForIngest, assertPublicUrlDeep } from "./ssrf.ts";
import { readTextLimited } from "./read-text.ts";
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
const MAX_FAILS = 5;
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
 * - 单轮 20s 预算；未配置令牌时零请求；preview（source.id=0）不读写游标。
 */
export async function openapiItems(
  source: Source,
  opts: { fetchImpl?: typeof fetch; dryRun?: boolean } = {}
): Promise<RawItem[]> {
  const token = (process.env.CJX8_OPENAPI_TOKEN ?? "").trim();
  if (!token) return [];

  const api = new URL(source.url);
  const origin = api.origin;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const dryRun = opts.dryRun === true || source.id === 0;
  const cfg = parseConfig(source.config);
  const limit = Math.min(Math.max(Number(cfg.limit ?? 50) || 50, 1), 50);
  const catchupMax = Math.min(Math.max(Number(cfg.catchupMax ?? 20) || 20, 1), 60);
  const categoryIds = String(cfg.categoryIds ?? "");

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
      const message = scrub(err instanceof Error ? err.message : String(err));
      if ((err as { permanent?: boolean }).permanent === true) {
        permanentSkipped += 1;
        advanced = minute;
        continue;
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

  // 整轮全是 400 且一条都没拿到：参数/授权故障，不能静默把游标推到 target
  if (permanentSkipped > 0 && successes === 0 && out.length === 0) {
    throw new Error("openapi 整轮 400：检查 minute 参数或授权状态");
  }
  // 瞬时失败（401/超时/非 JSON）导致整轮零数据：必须抛错让 ingest 写入 source_runs.error，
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
  if (res.status === 401) throw new Error("openapi 未授权：检查 CJX8_OPENAPI_TOKEN");
  if (res.status === 400) {
    const err = new Error("openapi 参数错误：minute 超出 7 天窗口或格式非法") as Error & {
      permanent?: boolean;
    };
    err.permanent = true;
    throw err;
  }
  if (!res.ok) throw new Error(`openapi HTTP ${res.status}`);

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
