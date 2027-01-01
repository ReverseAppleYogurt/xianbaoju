const pad = (n: number) => String(n).padStart(2, "0");

/**
 * 时区策略
 * ---------
 * 库里的时间戳是「站点本地时间」的裸字符串（`YYYY-MM-DD HH:MM:SS`，没有时区标记），
 * 所以解析时必须显式指定站点时区，不能交给 `new Date(str)`（无时区标记的 ISO 串
 * 按「运行环境本地时区」解释，服务器 UTC / 开发机 +08 会差 8 小时）。
 *
 * 站点时区来源（优先级从高到低）：
 * 1. `TZ_OFFSET`：固定偏移，如 `8` / `+08:00` / `-05:30`
 * 2. `SITE_TZ`：IANA 名称，如 `Asia/Shanghai`（也可写固定偏移形式）
 * 3. 默认 `Asia/Shanghai`
 *
 * 默认值与 docker/Dockerfile 里的 `TZ=Asia/Shanghai` 一致，因此已有数据无需迁移：
 * `stamp()` / `stampMinutesAgo()` 产出的字符串与旧实现逐字相同。
 */
const DEFAULT_SITE_TZ = "Asia/Shanghai";

type SiteParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const OFFSET_RE = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/;

function envValue(name: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  const raw = process.env[name];
  return raw && raw.trim() ? raw.trim() : undefined;
}

/** 把 `8` / `+08:00` / `-0530` 解析成分钟偏移；非法返回 null */
function parseOffset(raw: string): number | null {
  const m = OFFSET_RE.exec(raw.trim());
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = Number(m[3] ?? "0");
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  if (hours > 14 || minutes > 59) return null;
  return sign * (hours * 60 + minutes);
}

/** 固定偏移（分钟）；无 TZ_OFFSET 且 SITE_TZ 不是偏移写法时返回 null，走 IANA 时区 */
function fixedOffsetMinutes(): number | null {
  const offset = envValue("TZ_OFFSET");
  if (offset) {
    const parsed = parseOffset(offset);
    if (parsed !== null) return parsed;
  }
  const zone = envValue("SITE_TZ");
  if (zone && !/^[A-Za-z]/.test(zone)) {
    const parsed = parseOffset(zone);
    if (parsed !== null) return parsed;
  }
  return null;
}

function siteTimeZone(): string {
  return envValue("SITE_TZ") ?? DEFAULT_SITE_TZ;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const hit = formatterCache.get(timeZone);
  if (hit) return hit;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatterCache.set(timeZone, fmt);
  return fmt;
}

function pick(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const found = parts.find((p) => p.type === type);
  return found ? Number(found.value) : NaN;
}

/** 取某个 UTC 时刻在站点时区下的「墙上时间」 */
function siteParts(ms: number): SiteParts {
  const offset = fixedOffsetMinutes();
  if (offset !== null) {
    const d = new Date(ms + offset * 60_000);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }

  const parts = formatterFor(siteTimeZone()).formatToParts(new Date(ms));
  const hour = pick(parts, "hour");
  return {
    year: pick(parts, "year"),
    month: pick(parts, "month"),
    day: pick(parts, "day"),
    hour: Number.isFinite(hour) ? hour % 24 : 0,
    minute: pick(parts, "minute"),
    second: pick(parts, "second"),
  };
}

/** 站点时区相对 UTC 的分钟偏移（东为正），用于把墙上时间反解成 UTC 时刻 */
function zoneOffsetMinutes(ms: number): number {
  const p = siteParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** 站点时区墙上时间 -> UTC 毫秒（两轮补偿，兼容有夏令时的时区） */
function toUtcMs(p: SiteParts): number {
  const guess = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const once = guess - zoneOffsetMinutes(guess) * 60_000;
  return guess - zoneOffsetMinutes(once) * 60_000;
}

/** 处理 `YYYY-MM-DD[ HH:mm[:ss]]`（无时区标记，按站点时区解释） */
const LOCAL_STAMP_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/** 统一时间戳格式：YYYY-MM-DD HH:MM:SS（站点时区，与目标站一致） */
export function stamp(d: Date = new Date()): string {
  const p = siteParts(d.getTime());
  return (
    `${p.year}-${pad(p.month)}-${pad(p.day)} ` + `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`
  );
}

export function stampMinutesAgo(minutes: number): string {
  return stamp(new Date(Date.now() - minutes * 60_000));
}

/** 按秒回退的站点时区时间戳（秒级合并窗口用，避免向上取整到分钟多抑制最多 59s） */
export function stampSecondsAgo(seconds: number): string {
  return stamp(new Date(Date.now() - seconds * 1000));
}

/** 把存储字符串按站点时区解析成对应时刻（带时区标记的字符串交给原生解析） */
export function parseStamp(s: string): Date {
  const raw = s.trim();
  const m = LOCAL_STAMP_RE.exec(raw);
  if (!m) return new Date(raw);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return new Date(NaN);
  const hour = Number(m[4] ?? "0");
  const minute = Number(m[5] ?? "0");
  const second = Number(m[6] ?? "0");
  // 时分秒越界必须显式拒绝：Date.UTC 会把 10:99:00 归一化成同一天的 11:39:00 而不报错，
  // 下面的反解比对只查年月日，拦不住这类「日期没变、时刻被悄悄改写」的脏数据。
  if (hour > 23 || minute > 59 || second > 59) return new Date(NaN);
  const ms = toUtcMs({ year, month, day, hour, minute, second });
  // Date.UTC 会把 2026-02-31 归一化成 03-03 而不报错：反解比对，字段不一致说明源站给了非法日期
  const back = siteParts(ms);
  if (back.year !== year || back.month !== month || back.day !== day) return new Date(NaN);
  return new Date(ms);
}

/**
 * 列表时间：刚刚 / N分钟前（<60min）/ N小时前（<24h）/ N天前（<7d）
 * 再往前走绝对时间：同年 MM-DD HH:MM，跨年 YYYY-MM-DD（均按站点时区展示）
 * 非法或空输入返回「—」，避免脏数据被伪装成「刚刚」。
 */
export function relativeTime(s: string): string {
  const d = parseStamp(s);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return "—";
  const diff = Math.floor((Date.now() - ms) / 60_000);
  if (diff < 1) return "刚刚";
  if (diff < 60) return `${diff}分钟前`;
  if (diff < 60 * 24) return `${Math.floor(diff / 60)}小时前`;
  if (diff < 60 * 24 * 7) return `${Math.floor(diff / (60 * 24))}天前`;
  const p = siteParts(ms);
  if (p.year !== siteParts(Date.now()).year) return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export function hhmm(s: string): string {
  return s.slice(11, 16);
}

export function dateOnly(s: string): string {
  return s.slice(0, 10);
}

/** 例如 10-20 14:57 */
export function shortStamp(s: string): string {
  return `${s.slice(5, 10)} ${s.slice(11, 16)}`;
}

export function money(n: number | null | undefined): string {
  if (n === null || n === undefined) return "";
  return n % 1 === 0 ? `${n}` : n.toFixed(2);
}
