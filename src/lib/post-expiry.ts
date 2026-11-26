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
  // 负向断言排除「7点15分结束」里的「15分」：前面紧邻 点/冒号/数字 时那是时刻，不是时长。
  // 动词只认 截止/结束/截团：「有效期5分钟」是券有效期，不是帖子截止，不能据此隐藏帖子。
  const m = text.match(
    /(?<![\d:：点])(\d{1,3})\s*(分钟|分|小时)\s*(?:后|内)?\s*(?:截止|结束|截团)/
  );
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0 || n > 168) return null;
  const ms = m[2] === "小时" ? n * 3_600_000 : n * 60_000;
  return { expiresAt: wallClock(new Date(now.getTime() + ms)), confidence: "high" };
}

/** 构造某月某日的 23:59；日期不存在（2.30）返回 null；已过去且带月份则顺延到明年。 */
function monthDayAt(now: Date, month: number, day: number, hasMonth: boolean): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let year = now.getFullYear();
  let target = new Date(year, month - 1, day, 23, 59, 0);
  // Date 会自动把 2.30 滚到 3.2，用回读校验挡掉不存在的日期
  if (target.getMonth() !== month - 1) return null;
  if (hasMonth) {
    // 只有「比发布时刻还早 30 天以上」才判定为次年的日期（如 11 月发「1.16 截止」→ 明年 1 月）。
    // 不能一见「已过 now」就顺延：正文里「活动于10月31日0点结束」在 11-20 发布，
    // 说明**该活动当时已结束**，顺延成 2027 反而让它永不清理（2026-11-26 线上实测 21 条）。
    if (target.getTime() < now.getTime() - 30 * 86_400_000) {
      target = new Date(year + 1, month - 1, day, 23, 59, 0);
    }
  } else if (target.getTime() <= now.getTime()) {
    // 无月份的「D日截止」仍推进到最近的未来同日（下月），避免把 26 日看到的「25日截止」当过期。
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    target = new Date(year, month - 1, day, 23, 59, 0);
    if (target.getMonth() !== month - 1) return null;
  }
  return wallClock(target);
}

/**
 * 解析「M月D日 / D日 / D号 截止」——明确日期，高置信。
 * 2026-11-26 召回扩展：线上 262 条漏判里「26号截止」「截止到30号」占比高，补「号」与后向写法。
 */
function parseMonthDay(text: string, now: Date): ExpiryParseResult | null {
  const withMonth = text.match(
    /(?:^|[^\d])(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?\s*(?:[^，,。]{0,8})?(?:截止|结束|截团|前有效)/
  );
  // 线上真实样本「24日截止」「26号截止」无月份：只接受与 now 同月或下月的日，避免把「15分钟」误读。
  const withoutMonth = text.match(
    /(?:^|[^\d])(\d{1,2})\s*[日号]\s*(?:[^，,。]{0,6})?(?:截止|结束|截团)/
  );
  // 后向写法：「截止到30号」「截止3.31」由 parseDotDate 处理，这里管「截止到30号」
  const trailing = text.match(/(?:截止到|截止至|截止)\s*(\d{1,2})\s*[日号]/);
  if (withMonth) {
    const at = monthDayAt(now, Number(withMonth[1]), Number(withMonth[2]), true);
    return at ? { expiresAt: at, confidence: "high" } : null;
  }
  const dayStr = withoutMonth?.[1] ?? trailing?.[1];
  if (dayStr) {
    const at = monthDayAt(now, now.getMonth() + 1, Number(dayStr), false);
    return at ? { expiresAt: at, confidence: "high" } : null;
  }
  return null;
}

/**
 * 解析「M.D 截止 / 截止 M.D」——点分隔日期（线上样本：12.31截止 / 11.30截止 / 截止3.31）。
 * 只认带截止动词且月份 1–12、日 1–31，避免把价格「19.9」误读成日期。
 */
function parseDotDate(text: string, now: Date): ExpiryParseResult | null {
  // 间隔收紧到 4 字符 + 量词排除：正文里的「1.5kg」「9.9元」「19.9元包邮」不能因为
  // 后面不远处有「结束」就被当成日期（线上残留 7 条 2027 误判，如「贝亲…9.9元试用」）。
  // 间隔排除括号：括号内常是注释（线上样本「是9.9（不用管结束）试用」），不是截止语境。
  const forward = text.match(
    /(?:^|[^\d.])(\d{1,2})\s*[./]\s*(\d{1,2})\s*([^，,。（(]{0,4})?(?:截止|结束|截团)/
  );
  if (forward && /[元折]|kg|KG|ml|ML|包邮|克|毫升/.test(forward[3] ?? "")) return null;
  const backward = text.match(/(?:截止到|截止至|截止)\s*(\d{1,2})\s*[./]\s*(\d{1,2})/);
  const m = forward ?? backward;
  if (!m) return null;
  const at = monthDayAt(now, Number(m[1]), Number(m[2]), true);
  return at ? { expiresAt: at, confidence: "high" } : null;
}

/** 解析「月底/月末 截止」——月级精度但明确（线上样本：工行八闽有礼…月底截止）。 */
function parseMonthEnd(text: string, now: Date): ExpiryParseResult | null {
  if (!/(月底|月末)/.test(text)) return null;
  if (!/(截止|结束|截团|之前)/.test(text)) return null;
  const target = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 0);
  return { expiresAt: wallClock(target), confidence: "high" };
}

/** 解析「仅今天 / 今天最后一天 / 最后一天」——当天 23:59（线上样本：最后一天 淘宝闪购…）。 */
function parseTodayEnd(text: string, now: Date): ExpiryParseResult | null {
  if (!/(仅今天|今天最后一天|今日最后一天|最后一天|最后一天活动)/.test(text)) return null;
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 0);
  return { expiresAt: wallClock(target), confidence: "high" };
}

/** 解析「周五19点截止 / 截止周五19点」——周几 + 时刻（线上样本：黑眼圈社区 周五19点截止）。 */
function parseWeekday(text: string, now: Date): ExpiryParseResult | null {
  const m =
    text.match(
      /(?:周|星期)([一二三四五六日天])\s*(\d{1,2})\s*[点:：]?\s*(\d{1,2})?\s*分?\s*(?:前)?\s*(?:截止|结束|截团)/
    ) ?? text.match(/(?:截止|结束)\s*(?:周|星期)([一二三四五六日天])\s*(\d{1,2})\s*[点:：]?/);
  if (!m) return null;
  const map: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
  const dow = map[m[1]];
  if (dow === undefined) return null;
  const h = Number(m[2]);
  const min = m[3] ? Number(m[3]) : 0;
  if (!Number.isFinite(h) || h < 0 || h > 24 || min < 0 || min > 59) return null;
  // 取本周（含今天）该周几；若已过则保留当天（视为已过期），不擅自推到下周。
  const delta = (dow - now.getDay() + 7) % 7;
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + delta,
    h === 24 ? 23 : h,
    h === 24 ? 59 : min,
    0
  );
  return { expiresAt: wallClock(target), confidence: "high" };
}

/** 解析「7点15分结束 / 18:30 截止」——带分钟的时刻，避免被 parseRelative 当成「15 分钟」。 */
function parseClock(text: string, now: Date): ExpiryParseResult | null {
  const m =
    text.match(
      /(?:^|[^\d:：])(\d{1,2})\s*[点:：]\s*(\d{1,2})\s*分?\s*(?:前)?\s*(?:截止|结束|截团)/
    ) ?? text.match(/(?:截止|结束)\s*(?:到|至)?\s*(\d{1,2})\s*[点:：]\s*(\d{1,2})\s*分?/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || h < 0 || h > 24 || min < 0 || min > 59) return null;
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    h === 24 ? 23 : h,
    h === 24 ? 59 : min,
    0
  );
  return { expiresAt: wallClock(target), confidence: "high" };
}

/** 解析「18点结束」——无「今晚/今天」前缀的裸时刻；保留当天（已过即视为已过期）。 */
function parseBareHour(text: string, now: Date): ExpiryParseResult | null {
  // 排除前面已有 今晚/今天/今夜（交给 parseTonight，那里有 12 小时制换算）与带分钟的时刻（parseClock 已处理）
  const m = text.match(
    /(?<!今晚|今天|今夜)(?<!\d)(\d{1,2})\s*点\s*(?:整)?\s*(?:前)?\s*(?:截止|结束|截团)/
  );
  if (!m) return null;
  const h = Number(m[1]);
  if (!Number.isFinite(h) || h < 0 || h > 24) return null;
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    h === 24 ? 23 : h,
    h === 24 ? 59 : 0,
    0
  );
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
const PARSERS = [
  parseMonthDay,
  parseDotDate,
  parseWeekday,
  parseClock,
  parseMonthEnd,
  parseTodayEnd,
  parseTonight,
  parseBareHour,
  parseRelative,
];

/** 单段文本跑一遍解析链；顺序 = 明确度从高到低，先命中先返回。 */
function parseText(text: string, now: Date): ExpiryParseResult {
  let low: ExpiryParseResult | null = null;
  for (const parse of PARSERS) {
    const r = parse(text, now);
    if (r?.confidence === "high") return r;
    if (r?.confidence === "low" && !low) low = r;
  }
  return low ?? { expiresAt: "", confidence: "none" };
}

export function parsePostExpiry(
  input: { title?: string | null; content?: string | null },
  now: Date = new Date()
): ExpiryParseResult {
  const title = clampText(input.title);
  const content = clampText(input.content);
  if (!title.trim() && !content.trim()) return { expiresAt: "", confidence: "none" };
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return { expiresAt: "", confidence: "none" };
  }
  // 标题优先：正文常含活动规则/历史描述（「1.5kg」「活动于10月31日结束」），
  // 长文本噪声会把重量/旧日期误读成截止时间（线上实测 21 条 2027 误判）。
  const fromTitle = parseText(title, now);
  if (fromTitle.confidence === "high") return fromTitle;
  const fromBody = content
    ? parseText(content, now)
    : { expiresAt: "", confidence: "none" as const };
  if (fromBody.confidence === "high") return fromBody;
  if (fromTitle.confidence === "low") return fromTitle;
  if (fromBody.confidence === "low") return fromBody;
  return { expiresAt: "", confidence: "none" };
}
