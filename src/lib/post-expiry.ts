/**
 * 截止时间解析（网站升级方案 A4 / 纯函数）。
 *
 * 设计红线（来自方案 §5.2 / §8.1）：
 * - 低置信不写：只有明确「日期/时长 + 截止/结束/截团」的表达才给 high。
 * - 不臆造：单独「限时/秒杀/今天/双11」不给时间，返回空串 + none。
 * - 站点墙钟字符串口径（stamp() 同款 YYYY-MM-DD HH:mm），不做 UTC 转换。
 * - 纯函数：不读库、不读 clock 之外的全局、不抛异常、输入限长。
 */

export type ExpiryConfidence = "none" | "low" | "high";

export interface ExpiryParseResult {
  expiresAt: string;
  confidence: ExpiryConfidence;
}

const MAX_INPUT = 2000;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function wallClock(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function clampText(value: string | null | undefined): string {
  return typeof value === "string" ? value.slice(0, MAX_INPUT) : "";
}

/** 解析「N 分钟/小时 截止」——相对时长，高置信（采样：15分钟截止 / 1小时结束）。 */
function parseRelative(text: string, now: Date): ExpiryParseResult | null {
  const m = text.match(/(\d{1,3})\s*(分钟|分|小时)\s*(?:后|内)?\s*(?:截止|结束|截团|有效)/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0 || n > 168) return null;
  const ms = m[2] === "小时" ? n * 3_600_000 : n * 60_000;
  return { expiresAt: wallClock(new Date(now.getTime() + ms)), confidence: "high" };
}

/** 解析「M月D日 截止 / D日截止」——明确日期，高置信；年份缺失时按「不早于今天」推断。 */
function parseMonthDay(text: string, now: Date): ExpiryParseResult | null {
  const withMonth = text.match(
    /(?:^|[^\d])(\d{1,2})\s*月\s*(\d{1,2})\s*日?\s*(?:[^，,。]{0,8})?(?:截止|结束|截团)/
  );
  // 线上真实样本「24日截止」无月份：只接受与 now 同月或下月的日，避免把「15分钟」误读。
  const withoutMonth = text.match(
    /(?:^|[^\d])(\d{1,2})\s*日\s*(?:[^，,。]{0,6})?(?:截止|结束|截团)/
  );
  const m =
    withMonth ??
    (withoutMonth ? [withoutMonth[0], String(now.getMonth() + 1), withoutMonth[1]] : null);
  if (!m) return null;
  let month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let year = now.getFullYear();
  let target = new Date(year, month - 1, day, 23, 59, 0);
  if (target.getTime() <= now.getTime()) {
    // 已过/当前时刻的「D日截止」推进到未来：无月份→下月同日，有月份→明年同日。
    // 不用 -86400000 容差，否则「25日截止」在 26 日仍返回已过期时间（监督 2026-11-26）。
    if (withMonth) {
      target = new Date(year + 1, month - 1, day, 23, 59, 0);
    } else {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      target = new Date(year, month - 1, day, 23, 59, 0);
    }
  }
  return { expiresAt: wallClock(target), confidence: "high" };
}

/** 解析「今晚/今天 HH点 截止/结束/开秒」——明确时刻，高置信；无时刻只给 low。 */
function parseTonight(text: string, now: Date): ExpiryParseResult | null {
  const hasCue = /(今晚|今天|今夜)/.test(text);
  if (!hasCue || !/(截止|结束|截团|开秒|准时开|秒杀)/.test(text)) return null;
  const hourMatch = text.match(/(?:今晚|今天|今夜)\s*(\d{1,2})\s*[:点]/);
  if (hourMatch) {
    const raw = Number(hourMatch[1]);
    if (raw >= 0 && raw <= 24) {
      // 12 小时制下的「今晚」：8点→20:00；0点/12点→跨天到次日 00:00；24点→当天 23:59。
      // 监督 2026-11-26：旧实现 h=0 得到 12:00、h=12 得到当天 12:00，均错。
      let h = raw;
      let dayOffset = 0;
      if (/今晚|今夜/.test(text)) {
        if (raw === 24) h = 23;
        else if (raw === 0 || raw === 12) {
          h = 0;
          dayOffset = 1;
        } else if (raw < 12) h += 12;
      }
      const target = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + dayOffset,
        h,
        raw === 24 ? 59 : 0,
        0
      );
      return { expiresAt: wallClock(target), confidence: "high" };
    }
  }
  return { expiresAt: "", confidence: "low" };
}

/**
 * 解析帖子标题/正文的截止时间。
 * @param now 注入的「现在」，便于测试与站点墙钟口径统一（默认 new Date()）
 */
export function parsePostExpiry(
  input: { title?: string | null; content?: string | null },
  now: Date = new Date()
): ExpiryParseResult {
  const text = clampText(input.title) + " " + clampText(input.content);
  if (!text.trim() || !(now instanceof Date) || Number.isNaN(now.getTime())) {
    return { expiresAt: "", confidence: "none" };
  }
  let low: ExpiryParseResult | null = null;
  for (const parse of [parseRelative, parseMonthDay, parseTonight]) {
    const r = parse(text, now);
    if (r?.confidence === "high") return r;
    if (r?.confidence === "low" && !low) low = r;
  }
  return low ?? { expiresAt: "", confidence: "none" };
}
