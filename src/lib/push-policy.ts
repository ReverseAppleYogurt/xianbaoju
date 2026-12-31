/** 推送策略：免打扰时段 + 同类消息合并窗口，以及订阅偏好解析 */

import { duplicateScore, prepareTitle } from "./dedupe";
import { hhmm, parseStamp, stamp } from "./format";

export type PushPolicy = { quietStart: string; quietEnd: string; mergeWindowSec: number };

export const DEFAULT_PUSH_POLICY: PushPolicy = { quietStart: "", quietEnd: "", mergeWindowSec: 0 };

/** 同类消息判定与入库去重共用同一阈值/价格口径 */
const SIMILARITY_THRESHOLD = 0.82;
const MAX_MERGE_WINDOW_SEC = 3600;

/** 严格 "HH:MM"（站点本地 24 小时制）-> 0..1439；非法返回 null */
export function parseTimeOfDay(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 两端都合法且不同的免打扰时段；单端/非法/起止相同均视为未配置 */
export function parseQuietWindow(
  start: unknown,
  end: unknown
): { startMin: number; endMin: number } | null {
  const startMin = parseTimeOfDay(start);
  const endMin = parseTimeOfDay(end);
  if (startMin === null || endMin === null || startMin === endMin) return null;
  return { startMin, endMin };
}

/** 判断站点当前分钟是否落在免打扰时段（startMin > endMin 表示跨零点） */
export function isQuietHours(nowMinutes: number, start: string, end: string): boolean {
  const window = parseQuietWindow(start, end);
  if (!window) return false;
  if (window.startMin < window.endMin) {
    return nowMinutes >= window.startMin && nowMinutes < window.endMin;
  }
  return nowMinutes >= window.startMin || nowMinutes < window.endMin;
}

/** 合并窗口：0..3600 整数秒；空/undefined -> 0；非法抛 Error("合并窗口不合法") */
export function normalizeMergeWindow(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  let sec: number;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) throw new Error("合并窗口不合法");
    sec = raw;
  } else if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return 0;
    if (!/^\d+$/.test(text)) throw new Error("合并窗口不合法");
    sec = Number(text);
  } else {
    throw new Error("合并窗口不合法");
  }
  if (sec < 0 || sec > MAX_MERGE_WINDOW_SEC) throw new Error("合并窗口不合法");
  return sec;
}

/** 通道配置解析：非法字段回落默认值，不让脏配置阻断分发 */
export function parseChannelPolicy(config: Record<string, unknown>): PushPolicy {
  const window = parseQuietWindow(config.quietStart, config.quietEnd);
  let mergeWindowSec = 0;
  try {
    mergeWindowSec = normalizeMergeWindow(config.mergeWindowSec);
  } catch {
    mergeWindowSec = 0;
  }
  return {
    quietStart: window ? String(config.quietStart).trim() : "",
    quietEnd: window ? String(config.quietEnd).trim() : "",
    mergeWindowSec,
  };
}

/**
 * 写入前校验：免打扰必须成对填写且可解析、起止不同；合并窗口交给 normalizeMergeWindow。
 * 空串/空白与缺省一律视为未填写（与 parseChannelPolicy / 设置页 action 的 trim 口径一致）。
 */
export function assertChannelPolicyConfig(config: Record<string, unknown>): void {
  const isFilled = (raw: unknown): boolean => {
    if (raw === undefined || raw === null) return false;
    if (typeof raw === "string" && !raw.trim()) return false;
    return true;
  };
  const filledStart = isFilled(config.quietStart);
  const filledEnd = isFilled(config.quietEnd);
  if (filledStart !== filledEnd) throw new Error("免打扰开始和结束必须同时填写");
  if (filledStart && filledEnd) {
    const startMin = parseTimeOfDay(config.quietStart);
    const endMin = parseTimeOfDay(config.quietEnd);
    if (startMin === null || endMin === null || startMin === endMin) {
      throw new Error("免打扰时段不合法");
    }
  }
  if (config.mergeWindowSec !== undefined && config.mergeWindowSec !== null) {
    normalizeMergeWindow(config.mergeWindowSec);
  }
}

/** 复用 dedupe.duplicateScore 的三元组 Jaccard（阈值 0.82）、价格差与标题数字判据 */
export function isSimilarPushTitle(
  a: string,
  b: string,
  priceA?: number | null,
  priceB?: number | null
): boolean {
  const score = duplicateScore(prepareTitle(a), prepareTitle(b), priceA ?? null, priceB ?? null);
  return score !== null && score >= SIMILARITY_THRESHOLD;
}

/**
 * 合并窗口时间判定：created_at 按站点时区解析（parseStamp），距 nowMs 不超过 windowSec 秒
 * （闭区间）即在窗口内。非法/空时间戳或 windowSec<=0 一律不在窗口内。
 */
export function isWithinMergeWindow(createdAt: string, nowMs: number, windowSec: number): boolean {
  if (!(windowSec > 0)) return false;
  if (typeof createdAt !== "string" || !createdAt.trim()) return false;
  const createdMs = parseStamp(createdAt).getTime();
  if (!Number.isFinite(createdMs)) return false;
  // 未来时间戳（源站脏数据 / 时钟回拨）不属于「刚推送过」，不能永久压制新推送
  if (createdMs > nowMs + 60_000) return false;
  return nowMs - createdMs <= windowSec * 1000;
}

/**
 * 近期列表里是否有同 id 之外、与 target 相似的标题；windowSec<=0 直接关闭合并。
 * 列表项带 created_at 时按站点时区再校一次窗口（SQL 的 since 只到秒级字符串）；
 * 不带 created_at 的调用（用户级进程内合并缓存）沿用旧口径，不做时间过滤。
 */
export function findRecentSimilarPush(
  target: { id: number; title: string; price?: number | null },
  recent: readonly {
    id: number;
    title: string;
    price?: number | null;
    created_at?: string | null;
  }[],
  windowSec: number,
  nowMs: number = Date.now()
): boolean {
  if (windowSec <= 0) return false;
  const targetPrep = prepareTitle(target.title);
  const targetPrice = target.price ?? null;
  for (const item of recent) {
    if (item.id === target.id) continue;
    if (
      typeof item.created_at === "string" &&
      item.created_at.trim() !== "" &&
      !isWithinMergeWindow(item.created_at, nowMs, windowSec)
    ) {
      continue;
    }
    const score = duplicateScore(
      targetPrep,
      prepareTitle(item.title),
      targetPrice,
      item.price ?? null
    );
    if (score !== null && score >= SIMILARITY_THRESHOLD) return true;
  }
  return false;
}

/** 站点时区当前分钟数（0..1439） */
export function siteMinutesNow(now?: Date): number {
  return parseTimeOfDay(hhmm(stamp(now))) ?? 0;
}
