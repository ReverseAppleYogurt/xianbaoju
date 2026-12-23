/**
 * 京东联盟订单查询（jd.union.open.order.row.query）的纯逻辑与查询封装。
 *
 * 真实网关口径（2026-12-23 生产实测）：
 * - 时间格式必须是北京时间 `yyyy-MM-dd HH:mm:ss`；传 `yyyyMMddHH` 会返回 400 参数错误；
 * - startTime/endTime 间隔不能超过 1 小时，否则返回 453；
 * - 顶层响应字段是 `jd_union_open_order_row_query_responce`（官方拼写为 responce），
 *   内层是 `queryResult`（字符串化 JSON，或已是对象）；
 * - 解析后的 `data` 是扁平订单行数组（订单与 SKU 同一行），不是 skuList 嵌套；
 * - 佣金看 `estimateFee`（预估佣金）/ `actualFee`（实际佣金），`estimateCosPrice` 是计佣金额；
 * - `subUnionId` 需京东联盟运营开放白名单才回传，未开通时为空串。
 */
import { formatJdTimestamp, signParams, type JdUnionConfig, type Transport } from "./jd-union.ts";

export const JD_ORDER_QUERY_METHOD = "jd.union.open.order.row.query";
export const JD_ORDER_MAX_WINDOW_MS = 3_600_000;
export const JD_ORDER_MAX_PAGE_SIZE = 100;
export const JD_ORDER_PAGE_SIZE = 100;
export const JD_ORDER_LOOKBACK_DAYS_LIMIT = 90;

export type JdOrderQueryType = 1 | 2 | 3;

export type JdOrderWindow = {
  startMs: number;
  endMs: number;
  /** 北京时间 yyyy-MM-dd HH:mm:ss */
  startTime: string;
  endTime: string;
};

export type JdOrderRow = {
  orderId: string;
  skuId: string;
  skuName: string;
  orderTime: string;
  finishTime: string;
  modifyTime: string;
  validCode: number;
  statusLabel: string;
  subUnionId: string;
  postId: number;
  siteId: string;
  positionId: string;
  skuNum: number;
  price: number;
  estimateCosPrice: number;
  estimateFee: number;
  actualCosPrice: number;
  actualFee: number;
  commissionRate: number;
  finalRate: number;
  orderEmt: number;
  plus: number;
};

export type JdOrderSummary = {
  key: string;
  lines: number;
  quantity: number;
  estimateFee: number;
  actualFee: number;
};

export type JdOrderSnapshotSummary = {
  orderCount: number;
  lineCount: number;
  quantity: number;
  totalEstimateFee: number;
  totalActualFee: number;
  byAttribution: JdOrderSummary[];
};

export type JdOrderQueryParsedRow = Record<string, unknown>;

export type JdOrderQueryParseResult =
  | {
      ok: true;
      code: "200";
      rows: JdOrderQueryParsedRow[];
      hasMore: boolean;
      requestId: string;
    }
  | { ok: false; code: string; message: string };

export type JdOrderQueryErrorInfo = {
  code: string;
  message: string;
  window?: JdOrderWindow | undefined;
  pageIndex?: number | undefined;
};

export class JdOrderQueryError extends Error {
  readonly code: string;
  readonly window: JdOrderWindow | undefined;
  readonly pageIndex: number | undefined;

  constructor(info: JdOrderQueryErrorInfo) {
    super(info.message);
    this.name = "JdOrderQueryError";
    this.code = info.code;
    this.window = info.window;
    this.pageIndex = info.pageIndex;
  }
}

const ORDER_RESPONSE_KEYS: ReadonlySet<string> = new Set([
  "jd_union_open_order_row_query_response",
  "jd_union_open_order_row_query_responce",
]);

/** 京东联盟 sku/订单行有效码（官方文档口径，2026-12-23 核对） */
export const JD_ORDER_STATUS_LABELS: Readonly<Record<number, string>> = {
  2: "无效-拆单",
  3: "无效-取消",
  4: "无效-京东帮帮主订单",
  5: "无效-账号异常",
  6: "无效-赠品类目不返佣",
  7: "无效-校园订单",
  8: "无效-企业订单",
  9: "无效-团购订单",
  11: "无效-乡村推广员下单",
  13: "违规订单-其他",
  14: "无效-来源与备案网址不符",
  15: "待付款",
  16: "已付款",
  17: "已完成",
  19: "无效-佣金比例为0",
  20: "无效-此复购订单对应的首购订单无效",
  21: "无效-云店订单",
  22: "无效-PLUS会员佣金比例为0",
  23: "无效-支付有礼",
  24: "已付定金",
  25: "违规订单-流量劫持",
  26: "违规订单-流量异常",
  27: "违规订单-违反京东平台规则",
  28: "违规订单-多笔交易异常",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 兼容布尔、数字与字符串形式的网关布尔字段（字符串 "false" 不能当 true） */
function flag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = str(value).trim().toLowerCase();
  return text === "true" || text === "1";
}

/** 京东要求北京时间；显式按 UTC+8 计算，不依赖宿主时区 */
export function formatJdOrderDateTime(ms: number): string {
  return formatJdTimestamp(ms);
}

/** 解析北京时间 `yyyy-MM-dd HH:mm:ss`（省略秒时按 0 秒），非法返回 null */
export function parseJdOrderDateTime(text: string): number | null {
  const raw = String(text ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] ?? "0");
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc - 8 * 3_600_000;
}

/** 把 [startMs, endMs] 切成京东允许的 ≤1 小时连续窗口（无重叠、无空隙） */
export function planJdOrderWindows(
  startMs: number,
  endMs: number,
  maxWindowMs = JD_ORDER_MAX_WINDOW_MS
): JdOrderWindow[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new RangeError("查询时间必须是有限数字");
  }
  if (endMs <= startMs) throw new RangeError("结束时间必须晚于开始时间");
  if (!Number.isFinite(maxWindowMs) || maxWindowMs <= 0 || maxWindowMs > JD_ORDER_MAX_WINDOW_MS) {
    throw new RangeError("窗口长度必须在 (0, 3600000] 毫秒内");
  }
  const windows: JdOrderWindow[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const next = Math.min(cursor + maxWindowMs, endMs);
    windows.push({
      startMs: cursor,
      endMs: next,
      startTime: formatJdTimestamp(cursor),
      endTime: formatJdTimestamp(next),
    });
    cursor = next;
  }
  return windows;
}

export type JdOrderQueryParamsInput = {
  config: Pick<JdUnionConfig, "appKey" | "appSecret">;
  type: JdOrderQueryType;
  startTime: string;
  endTime: string;
  pageIndex?: number;
  pageSize?: number;
  nowMs?: number;
};

/** 组装带签名的表单参数；签名函数与转链共用 jd-union.ts 的 signParams（MD5 大写） */
export function buildJdOrderQueryParams(input: JdOrderQueryParamsInput): Record<string, string> {
  const pageIndex = Math.max(1, Math.floor(input.pageIndex ?? 1));
  const pageSize = Math.min(
    JD_ORDER_MAX_PAGE_SIZE,
    Math.max(1, Math.floor(input.pageSize ?? JD_ORDER_PAGE_SIZE))
  );
  const orderReq = {
    pageIndex,
    pageSize,
    type: input.type,
    startTime: input.startTime,
    endTime: input.endTime,
  };
  const unsigned: Record<string, string> = {
    method: JD_ORDER_QUERY_METHOD,
    app_key: input.config.appKey,
    // 京东网关 timestamp 必须是北京时间；v=2.0 实测被拒，必须 v=1.0
    timestamp: formatJdTimestamp(input.nowMs ?? Date.now()),
    format: "json",
    v: "1.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({ orderReq }),
  };
  return { ...unsigned, sign: signParams(unsigned, input.config.appSecret) };
}

/**
 * 解析京东订单查询响应：兼容顶层 responce/response、内层 queryResult/result/getResult、
 * 内层字符串化 JSON 或对象、data 直接数组或 data.orderRowResp（数组/单对象）。
 * 成功判据为内层 code === "200"；错误返回脱敏 code/message，不抛异常。
 */
export function parseJdOrderQueryResponse(input: unknown): JdOrderQueryParseResult {
  let payload = input;
  if (typeof input === "string") {
    try {
      payload = JSON.parse(input);
    } catch {
      return { ok: false, code: "INVALID_JSON", message: "响应不是 JSON" };
    }
  }
  const record = asRecord(payload);
  if (!record) return { ok: false, code: "UNKNOWN_RESPONSE", message: "响应不是对象" };

  const errorResponse = asRecord(record.error_response);
  if (errorResponse) {
    return {
      ok: false,
      code: str(errorResponse.error_code ?? errorResponse.code),
      message: str(
        errorResponse.error_msg ?? errorResponse.msg ?? errorResponse.sub_msg ?? "网关报错"
      ),
    };
  }

  const responseKey =
    Object.keys(record).find((key) => ORDER_RESPONSE_KEYS.has(key)) ??
    Object.keys(record).find((key) => key.startsWith("jd_union_open_order_row_query_"));
  if (!responseKey) {
    return { ok: false, code: "UNKNOWN_RESPONSE", message: "未找到京东订单查询响应体" };
  }
  const body = asRecord(record[responseKey]) ?? {};
  let rawResult: unknown = body.queryResult ?? body.result ?? body.getResult;
  if (rawResult === undefined) {
    // 兜底：个别网关直接把内层字段平铺在响应体里
    if (str(body.code) === "200") rawResult = body;
    else {
      return {
        ok: false,
        code: str(body.code ?? "UNKNOWN"),
        message: str(body.message ?? body.msg ?? "京东订单查询失败"),
      };
    }
  }

  let inner: unknown = rawResult;
  if (typeof rawResult === "string") {
    try {
      inner = JSON.parse(rawResult);
    } catch {
      return {
        ok: false,
        code: "INVALID_RESULT",
        message: `订单结果不是合法 JSON：${rawResult.slice(0, 120)}`,
      };
    }
  }
  const result = asRecord(inner);
  if (!result) return { ok: false, code: "INVALID_RESULT", message: "订单结果结构无法识别" };

  const code = str(result.code ?? result.error_code ?? "");
  if (code !== "200") {
    return {
      ok: false,
      code: code || "UNKNOWN",
      message: str(result.message ?? result.msg ?? result.errorMessage ?? "京东订单查询失败"),
    };
  }

  const data = result.data;
  let rows: JdOrderQueryParsedRow[] = [];
  if (Array.isArray(data)) {
    rows = data.filter((item): item is JdOrderQueryParsedRow => Boolean(asRecord(item)));
  } else {
    const dataRecord = asRecord(data);
    if (dataRecord) {
      const nested = dataRecord.orderRowResp ?? dataRecord.data;
      if (Array.isArray(nested)) {
        rows = nested.filter((item): item is JdOrderQueryParsedRow => Boolean(asRecord(item)));
      } else {
        const single = asRecord(nested);
        if (single) rows = [single];
      }
    }
  }
  return {
    ok: true,
    code: "200",
    rows,
    hasMore: flag(result.hasMore ?? result.has_more),
    requestId: str(result.requestId ?? result.request_id),
  };
}

export function jdOrderStatusLabel(validCode: number): string {
  const label = JD_ORDER_STATUS_LABELS[validCode];
  return label ?? (validCode ? `未知(${validCode})` : "未知");
}

/** 从 subUnionId 提取帖子 id（仅认严格 `post_<正整数>`）；未开通白名单/非该格式返回 0 */
export function postIdFromSubUnionId(subUnionId: string): number {
  const m = /^post_([1-9]\d*)$/.exec(String(subUnionId ?? "").trim());
  if (!m) return 0;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : 0;
}

export function normalizeJdOrderRow(raw: unknown): JdOrderRow | null {
  const row = asRecord(raw);
  if (!row) return null;
  const orderId = str(row.orderId ?? row.order_id).trim();
  if (!orderId) return null;
  const skuId = str(row.skuId ?? row.sku_id).trim();
  const validCode = Math.trunc(num(row.validCode ?? row.valid_code));
  const subUnionId = str(row.subUnionId ?? row.sub_union_id).trim();
  return {
    orderId,
    skuId,
    skuName: str(row.skuName ?? row.sku_name).trim(),
    orderTime: str(row.orderTime ?? row.order_time).trim(),
    finishTime: str(row.finishTime ?? row.finish_time).trim(),
    modifyTime: str(row.modifyTime ?? row.modify_time).trim(),
    validCode,
    statusLabel: jdOrderStatusLabel(validCode),
    subUnionId,
    postId: postIdFromSubUnionId(subUnionId),
    siteId: str(row.siteId ?? row.site_id).trim(),
    positionId: str(row.positionId ?? row.position_id).trim(),
    skuNum: Math.trunc(num(row.skuNum ?? row.sku_num)),
    price: num(row.price),
    estimateCosPrice: num(row.estimateCosPrice ?? row.estimate_cos_price),
    estimateFee: num(row.estimateFee ?? row.estimate_fee),
    actualCosPrice: num(row.actualCosPrice ?? row.actual_cos_price),
    actualFee: num(row.actualFee ?? row.actual_fee),
    commissionRate: num(row.commissionRate ?? row.commission_rate),
    finalRate: num(row.finalRate ?? row.final_rate),
    orderEmt: Math.trunc(num(row.orderEmt ?? row.order_emt)),
    plus: Math.trunc(num(row.plus)),
  };
}

export function jdOrderRowKey(row: Pick<JdOrderRow, "orderId" | "skuId">): string {
  return `${row.orderId}:${row.skuId}`;
}

export function jdOrderAttributionKey(row: Pick<JdOrderRow, "subUnionId">): string {
  const sub = String(row.subUnionId ?? "").trim();
  return sub.startsWith("post_") ? sub : "（无归因）";
}

/** 按归因位汇总；佣金必须加 estimateFee/actualFee（不是 estimateCosPrice） */
export function summarizeJdOrders(rows: JdOrderRow[]): JdOrderSummary[] {
  const map = new Map<string, JdOrderSummary>();
  for (const row of rows) {
    const key = jdOrderAttributionKey(row);
    const acc = map.get(key) ?? { key, lines: 0, quantity: 0, estimateFee: 0, actualFee: 0 };
    acc.lines += 1;
    acc.quantity += row.skuNum;
    acc.estimateFee += row.estimateFee;
    acc.actualFee += row.actualFee;
    map.set(key, acc);
  }
  return [...map.values()].sort(
    (a, b) => b.estimateFee - a.estimateFee || a.key.localeCompare(b.key)
  );
}

export function summarizeJdOrdersSnapshot(rows: JdOrderRow[]): JdOrderSnapshotSummary {
  const orderIds = new Set<string>();
  let quantity = 0;
  let totalEstimateFee = 0;
  let totalActualFee = 0;
  for (const row of rows) {
    orderIds.add(row.orderId);
    quantity += row.skuNum;
    totalEstimateFee += row.estimateFee;
    totalActualFee += row.actualFee;
  }
  return {
    orderCount: orderIds.size,
    lineCount: rows.length,
    quantity,
    totalEstimateFee,
    totalActualFee,
    byAttribution: summarizeJdOrders(rows),
  };
}

function compareOrderRows(a: JdOrderRow, b: JdOrderRow): number {
  if (a.orderTime !== b.orderTime) return a.orderTime < b.orderTime ? 1 : -1;
  if (a.orderId !== b.orderId) return a.orderId < b.orderId ? 1 : -1;
  return a.skuId.localeCompare(b.skuId);
}

/** 幂等合并（orderId+skuId 为键）：同键覆盖并计入 updated，新键计入 added */
export function mergeJdOrders(
  existing: JdOrderRow[],
  incoming: JdOrderRow[]
): { rows: JdOrderRow[]; added: number; updated: number } {
  const map = new Map<string, JdOrderRow>();
  for (const row of existing) map.set(jdOrderRowKey(row), row);
  let added = 0;
  let updated = 0;
  for (const row of incoming) {
    const key = jdOrderRowKey(row);
    if (map.has(key)) updated += 1;
    else added += 1;
    map.set(key, row);
  }
  const rows = [...map.values()].sort(compareOrderRows);
  return { rows, added, updated };
}

export type JdOrderTransportConfig = {
  appKey: string;
  appSecret: string;
  apiUrl: string;
  timeoutMs: number;
};

export type FetchJdOrderRowsOptions = {
  config: JdOrderTransportConfig;
  transport: Transport;
  type?: JdOrderQueryType;
  startMs: number;
  endMs: number;
  pageSize?: number;
  maxPages?: number;
  maxWindowMs?: number;
  delayMs?: number;
  now?: () => number;
  onWindow?: (info: {
    window: JdOrderWindow;
    pages: number;
    rawRows: number;
    rows: JdOrderRow[];
  }) => void | Promise<void>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 按 1 小时窗口 + 翻页拉取订单行；任一窗口/页失败抛 JdOrderQueryError（带 code 与窗口）。
 * 不修改任何全局状态；delayMs 用于脚本侧限速，测试可传 0。
 */
export async function fetchJdOrderRows(options: FetchJdOrderRowsOptions): Promise<{
  rows: JdOrderRow[];
  pages: number;
  windows: number;
}> {
  const {
    config,
    transport,
    startMs,
    endMs,
    type = 3,
    pageSize = JD_ORDER_PAGE_SIZE,
    maxPages = 50,
    maxWindowMs = JD_ORDER_MAX_WINDOW_MS,
    delayMs = 0,
    now = Date.now,
  } = options;
  const windows = planJdOrderWindows(startMs, endMs, maxWindowMs);
  const allRows: JdOrderRow[] = [];
  let totalPages = 0;
  let requests = 0;

  for (const window of windows) {
    let pageIndex = 1;
    const windowRows: JdOrderRow[] = [];
    let rawRows = 0;
    for (;;) {
      if (pageIndex > maxPages) {
        throw new JdOrderQueryError({
          code: "MAX_PAGES",
          message: `分页超过上限 maxPages=${maxPages}`,
          window,
          pageIndex,
        });
      }
      if (delayMs > 0 && requests > 0) await sleep(delayMs);
      const params = buildJdOrderQueryParams({
        config,
        type,
        startTime: window.startTime,
        endTime: window.endTime,
        pageIndex,
        pageSize,
        nowMs: now(),
      });
      const res = await transport({
        url: config.apiUrl,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      requests += 1;
      if (res.status !== 200) {
        throw new JdOrderQueryError({
          code: `HTTP_${res.status}`,
          message: `订单查询失败 HTTP ${res.status}`,
          window,
          pageIndex,
        });
      }
      const parsed = parseJdOrderQueryResponse(res.text);
      if (!parsed.ok) {
        throw new JdOrderQueryError({
          code: parsed.code,
          message: `订单查询失败 code=${parsed.code} ${parsed.message}`.trim(),
          window,
          pageIndex,
        });
      }
      totalPages += 1;
      rawRows += parsed.rows.length;
      for (const raw of parsed.rows) {
        const row = normalizeJdOrderRow(raw);
        if (row) windowRows.push(row);
      }
      if (!parsed.hasMore || parsed.rows.length === 0) break;
      pageIndex += 1;
    }
    allRows.push(...windowRows);
    await options.onWindow?.({ window, pages: pageIndex, rawRows, rows: windowRows });
  }

  return { rows: allRows, pages: totalPages, windows: windows.length };
}
