#!/usr/bin/env node
/**
 * stat_events 保留期清理（工程师优化，2026-11-23）。
 *
 * 背景：stat_events 是逐事件明细表（每 PV/点击/安全事件一行），只增不减。
 * 日均几千行时一年百万行级，实时查询（GROUP BY visitor_key / 窗口函数取末次 PV）
 * 会随表线性变慢。日聚合已落 stat_daily（趋势图走它，不受清理影响），
 * 明细只需保留有限窗口供后台面板（最长窗口 90 天）。
 *
 * 策略：删除 created_at < now - RETENTION_DAYS 的行；分批删除（默认 5000 行/批），
 * 每批一个事务，避免长事务锁库影响在线写入。默认保留 180 天，可用环境变量覆盖。
 * 幂等：重复执行只会删 0 行。
 *
 * 与 aggregate-stats.mjs 一样走 better-sqlite3 直连（宿主机 cron，无应用进程上下文）。
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

const DB_PATH =
  process.env.DB_PATH && path.isAbsolute(process.env.DB_PATH)
    ? process.env.DB_PATH
    : path.join(process.cwd(), "data/zhxb.db");

/** 保留天数：空串/纯空白/undefined 视为未设置（180 天）；非空数值仍按 30 天下限 clamp。
 * Number("") === 0 是有限数，若不先排除空白会被 clamp 成 30 天，静默缩短默认保留期。 */
export function resolveRetentionDays(raw = process.env.STAT_RETENTION_DAYS) {
  const value = typeof raw === "string" ? raw.trim() : raw;
  if (value === undefined || value === null || value === "") return 180;
  return Math.max(30, Number.isFinite(Number(value)) ? Number(value) : 180);
}
const RETENTION_DAYS = resolveRetentionDays();
const BATCH = Math.max(500, Number(process.env.STAT_PRUNE_BATCH) || 5000);

/** 站点时区墙钟偏移：与 format.ts / prune.mjs 同口径（8 / +08:00 / -0530），默认 UTC+8。
 * 不能 Number("480")——那会变成 480 小时偏移把 cutoff 推错并误删窗口内数据。
 * 优先级 TZ_OFFSET > SITE_TZ > UTC+8：TZ_OFFSET 时/分越界（如 15:00 或 8:99）与 format.ts
 * 一致拒绝并回退 UTC+8；无有效 TZ_OFFSET 时 SITE_TZ 支持 IANA 名称（含夏令时）或固定偏移，
 * 非法则回退 UTC+8。 */
const OFFSET_RE = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/;
function offsetFromIntlName(name) {
  if (name === "GMT") return 0;
  const m = /^GMT([+-])(\d{2}):?(\d{2})$/.exec(name);
  if (!m) return null;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 14 || mm > 59) return null;
  return (m[1] === "-" ? -1 : 1) * (hh * 60 + mm);
}
/** SITE_TZ 的当前分钟偏移（IANA 含夏令时，或固定偏移）；未设置/非法返回 null */
export function siteTzOffsetMinutes(now = new Date()) {
  const zone = (process.env.SITE_TZ ?? "").trim();
  if (!zone) return null;
  const m = OFFSET_RE.exec(zone);
  if (m) {
    const hh = Number(m[2]);
    const mm = Number(m[3] ?? 0);
    if (hh > 14 || mm > 59) return null;
    return (m[1] === "-" ? -1 : 1) * (hh * 60 + mm);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "longOffset",
    }).formatToParts(now);
    return offsetFromIntlName(parts.find((p) => p.type === "timeZoneName")?.value ?? "");
  } catch {
    return null;
  }
}
export function tzOffsetMinutes() {
  const raw = (process.env.TZ_OFFSET ?? "").trim();
  const m = OFFSET_RE.exec(raw);
  if (!m) return siteTzOffsetMinutes() ?? 8 * 60;
  const hh = Number(m[2]);
  const mm = Number(m[3] ?? 0);
  if (hh > 14 || mm > 59) return 8 * 60; // 现实时区最大 ±14
  return (m[1] === "-" ? -1 : 1) * (hh * 60 + mm);
}
export function cutoffStamp(retentionDays = RETENTION_DAYS) {
  const d = new Date(Date.now() - retentionDays * 24 * 3600 * 1000 + tzOffsetMinutes() * 60_000);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

// 仅作为 cron 脚本直接执行时连接数据库；被测试 import 纯函数时不得触碰 DB。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const Database = require("better-sqlite3");
  const db = new Database(DB_PATH);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    const cutoff = cutoffStamp();
    let removed = 0;
    // stat_daily 只聚合 pageview/click，但不依赖明细存在——删明细不影响已聚合行
    for (;;) {
      const info = db
        .prepare(
          "DELETE FROM stat_events WHERE rowid IN (SELECT rowid FROM stat_events WHERE created_at < ? LIMIT ?)"
        )
        .run(cutoff, BATCH);
      const n = Number(info.changes ?? 0);
      removed += n;
      if (n < BATCH) break;
    }
    console.log(
      JSON.stringify({ event: "stat_prune", cutoff, retentionDays: RETENTION_DAYS, removed })
    );
  } finally {
    db.close();
  }
}
