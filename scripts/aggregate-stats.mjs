/**
 * 统计日聚合：把 stat_events 按 UTC+8 自然日重算成 stat_daily。
 *
 *   node scripts/aggregate-stats.mjs                  # 聚昨天（UTC+8）
 *   node scripts/aggregate-stats.mjs 2026-10-11       # 聚指定日
 *   node scripts/aggregate-stats.mjs --all            # 从最早事件重算到昨天
 *
 * 数据层与 scripts/prune.mjs 一致：better-sqlite3 + WAL，DB_PATH 从 env 读，默认 data/zhxb.db。
 * 日期用 TZ_OFFSET（默认 UTC+8）换算后取 UTC 字段，不依赖容器/宿主机本地时区。
 * 幂等：先 DELETE 当日 stat_daily 再整批重插，全程单事务；stat_events 只读，永不删除。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const arg = process.argv[2];

const pad = (n) => String(n).padStart(2, "0");
// 与 prune.mjs 同一套偏移算法：容器 TZ 不一定是 Asia/Shanghai
const offsetMatch = /^([+-]?)(\d{1,2})(?::?(\d{2}))?$/.exec((process.env.TZ_OFFSET ?? "").trim());
const offsetMin = offsetMatch
  ? (offsetMatch[1] === "-" ? -1 : 1) * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3] ?? 0))
  : 8 * 60; // 默认 Asia/Shanghai = UTC+8

const ymd = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const shiftDay = (date, delta) => {
  const [y, m, d] = date.split("-").map(Number);
  return ymd(Date.UTC(y, m - 1, d) + delta * 86_400_000);
};
const dayRange = (date) => [`${date} 00:00:00`, `${shiftDay(date, 1)} 00:00:00`];
const listDays = (from, to) => {
  const dates = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) dates.push(day);
  return dates;
};

function fail(msg) {
  console.error(`[stats:rollup] ${msg}`);
  process.exit(1);
}

if (process.argv.length > 3) fail("一次只能传一个日期或 --all");
if (arg && arg !== "--all" && !/^\d{4}-\d{2}-\d{2}$/.test(arg)) fail(`无法识别参数：${arg}`);
if (arg && arg !== "--all") {
  const [y, m, d] = arg.split("-").map(Number);
  if (ymd(Date.UTC(y, m - 1, d)) !== arg) fail(`非法日期：${arg}`);
}
if (!fs.existsSync(file)) fail(`找不到 ${file}（可用 DB_PATH 指定）`);

const yesterday = ymd(Date.now() + offsetMin * 60_000 - 86_400_000);
const db = new Database(file);
try {
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000"); // 与 web 进程同机写，短等锁，避免偶发 SQLITE_BUSY

  const delDay = db.prepare("DELETE FROM stat_daily WHERE stat_date = ?");
  const insDay = db.prepare(
    "INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks) VALUES (?, ?, ?, ?, ?, ?)"
  );
  // uv 统一口径：pageview 事件的 visitor_key 去重；click 只进 clicks。
  const siteStmt = db.prepare(`
    SELECT COUNT(*) AS events,
           COALESCE(SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END), 0) AS pv,
           COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) AS uv,
           COALESCE(SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END), 0) AS clicks
    FROM stat_events
    WHERE created_at >= ? AND created_at < ?
      AND kind IN ('pageview', 'click')
  `);
  const channelStmt = db.prepare(`
    SELECT channel_slug AS slug,
           COALESCE(SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END), 0) AS pv,
           COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) AS uv,
           COALESCE(SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END), 0) AS clicks
    FROM stat_events
    WHERE created_at >= ? AND created_at < ?
      AND kind IN ('pageview', 'click')
      AND channel_slug IS NOT NULL AND channel_slug <> ''
    GROUP BY channel_slug
  `);
  // scope='post' 的维度键只有 target_id（与 stat_daily 主键一致）：
  // 按 (kind, target_id) 取事件，但对同一 target_id 折叠成一行，避免同日两行撞主键。
  const postStmt = db.prepare(`
    SELECT target_id,
           COALESCE(SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END), 0) AS pv,
           COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) AS uv,
           COALESCE(SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END), 0) AS clicks
    FROM stat_events
    WHERE created_at >= ? AND created_at < ?
      AND kind IN ('pageview', 'click')
      AND target_type = 'post' AND target_id > 0
    GROUP BY target_id
  `);

  function applyDay(date) {
    const [start, end] = dayRange(date);
    const site = siteStmt.get(start, end);
    delDay.run(date); // 先删后插：连带清掉「当天已无事件」的旧 scope 行
    insDay.run(date, "site", 0, site.pv, site.uv, site.clicks);
    for (const row of channelStmt.all(start, end)) {
      insDay.run(date, `channel:${row.slug}`, 0, row.pv, row.uv, row.clicks);
    }
    for (const row of postStmt.all(start, end)) {
      insDay.run(date, "post", row.target_id, row.pv, row.uv, row.clicks);
    }
    return site.events;
  }

  // 单日与 --all 都只开一个事务：任一处抛错，整天/整段全部回滚。
  const runOne = db.transaction(applyDay);
  const runMany = db.transaction((dates) => {
    let total = 0;
    for (const d of dates) total += applyDay(d);
    return total;
  });

  let dates;
  if (arg === "--all") {
    const min = db.prepare("SELECT MIN(created_at) AS min FROM stat_events").get().min;
    dates = min ? listDays(String(min).slice(0, 10), yesterday) : [];
  } else {
    dates = [arg ?? yesterday];
  }

  const events = dates.length === 0 ? 0 : dates.length === 1 ? runOne(dates[0]) : runMany(dates);
  console.log(
    JSON.stringify({ event: "stat_rollup", date: dates.at(-1) ?? null, days: dates.length, events })
  );
} finally {
  db.close();
}
