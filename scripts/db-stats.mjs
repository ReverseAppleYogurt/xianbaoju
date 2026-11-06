#!/usr/bin/env node
/**
 * 数据库体检（只读，不启动服务，看的是最近一次落盘的快照）。
 *
 *   node scripts/db-stats.mjs           # 人读
 *   node scripts/db-stats.mjs --json    # 机读（给别的脚本/模型用）
 *   DB_PATH=data/other.db node scripts/db-stats.mjs
 *
 * 平时排查「空频道 / 演示残留 / 源空转 / 索引是否重建」都用它，别再手写 sql.js 片段。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const dbPath = path.resolve(root, process.env.DB_PATH || "data/zhxb.db");
const asJson = process.argv.includes("--json");

/**
 * 数据层已是 better-sqlite3 + WAL：只读打开就能同时看到主库与 `-wal` 里的最新数据。
 * 注意**不要**改回 sql.js 读文件——WAL 里未 checkpoint 的数据它会读不到，统计会偏少。
 */
const raw = new Database(dbPath, { readonly: true, fileMustExist: true });

// 适配 sql.js 的 exec 返回结构，下面几十处 `db.exec(...)[0].values` 无需改动
function exec(sql) {
  const stmt = raw.prepare(sql);
  if (!stmt.reader) {
    stmt.run();
    return [];
  }
  const columns = stmt.columns().map((c) => c.name);
  const rows = stmt.all();
  return [{ columns, values: rows.map((row) => columns.map((c) => row[c])) }];
}
const db = { exec, close: () => raw.close() };

// better-sqlite3 的 .all() 一次取完，语义与 sql.js 的 bind/step/getAsObject 等价
const rows = (sql, params = []) => raw.prepare(sql).all(...params);
const one = (sql, params = []) => rows(sql, params)[0] || {};

const stat = fs.statSync(dbPath);
const totals = one(`
  SELECT COUNT(*) AS total,
         SUM(status = 'published') AS published,
         SUM(status = 'draft') AS draft,
         SUM(IFNULL(image, '') <> '') AS withImage,
         SUM(substr(published_at, 1, 10) = date('now', 'localtime')) AS today
  FROM posts`);
const demoPosts = Number(
  one(`SELECT COUNT(*) AS c FROM posts
       WHERE fingerprint LIKE 'seed-%' OR source_name LIKE '演示源%'`).c
);
const demoSources = Number(one(`SELECT COUNT(*) AS c FROM sources WHERE name LIKE '演示源%'`).c);
const channels = rows(`SELECT c.slug, c.name,
    (SELECT COUNT(*) FROM posts p WHERE p.channel_id = c.id AND p.status = 'published') AS posts
  FROM channels c ORDER BY c.sort ASC, c.id ASC`);
const sources = rows(`SELECT s.id, s.name, s.type, s.is_active, s.channel_id,
    (SELECT COUNT(*) FROM source_runs r WHERE r.source_id = s.id) AS runs,
    (SELECT COALESCE(SUM(added), 0) FROM source_runs r WHERE r.source_id = s.id) AS added,
    (SELECT MAX(started_at) FROM source_runs r WHERE r.source_id = s.id) AS last_run
  FROM sources s ORDER BY s.id ASC`);
const lastRuns = rows(`SELECT r.id, r.source_id, s.name, r.fetched, r.added, r.skipped, r.error,
    r.started_at
  FROM source_runs r LEFT JOIN sources s ON s.id = r.source_id
  ORDER BY r.id DESC LIMIT 8`);
const meta = Object.fromEntries(rows(`SELECT k, v FROM channels_meta`).map((r) => [r.k, r.v]));

let ftsRows = null;
try {
  ftsRows = Number(one(`SELECT COUNT(*) AS c FROM posts_fts`).c);
} catch {
  ftsRows = null; // 老库还没装索引
}

const empty = channels.filter((c) => Number(c.posts) === 0);
const report = {
  file: {
    path: dbPath,
    sizeMb: Number((stat.size / 1024 / 1024).toFixed(2)),
    mtime: stat.mtime.toISOString(),
  },
  posts: {
    total: Number(totals.total || 0),
    published: Number(totals.published || 0),
    draft: Number(totals.draft || 0),
    withImage: Number(totals.withImage || 0),
    today: Number(totals.today || 0),
  },
  demo: { posts: demoPosts, sources: demoSources, purged: meta.demo_purged === "1" },
  channels: {
    total: channels.length,
    empty: empty.map((c) => `${c.slug}(${c.name})`),
    counts: Object.fromEntries(channels.map((c) => [c.slug, Number(c.posts)])),
  },
  sources: sources.map((s) => ({
    id: Number(s.id),
    name: s.name,
    type: s.type,
    active: Number(s.is_active) === 1,
    channelId: Number(s.channel_id),
    runs: Number(s.runs || 0),
    added: Number(s.added || 0),
    lastRun: s.last_run || "-",
  })),
  lastRuns: lastRuns.map((r) => ({
    source: r.name || `#${r.source_id}`,
    fetched: Number(r.fetched || 0),
    added: Number(r.added || 0),
    skipped: Number(r.skipped || 0),
    error: r.error || "",
    at: r.started_at,
  })),
  meta,
  fts: {
    rows: ftsRows,
    version: meta.fts_version ?? null,
    synced: ftsRows === null ? null : ftsRows === Number(totals.total || 0),
  },
};
db.close();

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const pad = (value, width) => String(value).padEnd(width);
const line = (label, value) => console.log(`  ${pad(label, 12)}${value}`);

console.log(`\n== 文件  ${report.file.path}`);
line("大小", `${report.file.sizeMb} MB`);
line("最后落盘", report.file.mtime);
console.log(`\n== 内容`);
line(
  "线报",
  `${report.posts.total} 条（发布 ${report.posts.published} / 草稿 ${report.posts.draft}）`
);
line("带图", `${report.posts.withImage} 条`);
line("今日入库", `${report.posts.today} 条`);
line(
  "演示残留",
  `内容 ${report.demo.posts} 条 / 演示源 ${report.demo.sources} 个 / 已下线标记 ${report.demo.purged ? "是" : "否"}`
);
line(
  "索引",
  report.fts.rows === null
    ? "未安装"
    : `${report.fts.rows} 行，版本 ${report.fts.version}，${report.fts.synced ? "与 posts 一致" : "与 posts 不一致"}`
);

console.log(`\n== 频道 ${report.channels.total} 个，空 ${empty.length} 个`);
if (empty.length) console.log(`  ${empty.map((c) => `${c.slug}(${c.name})`).join("、")}`);

console.log(`\n== 采集源`);
for (const s of report.sources) {
  console.log(
    `  ${pad(`#${s.id}`, 5)}${pad(s.name, 22)}${pad(s.type, 6)}${pad(s.active ? "on" : "off", 4)}` +
      `runs ${pad(s.runs, 5)}added ${pad(s.added, 6)}last ${s.lastRun}`
  );
}

console.log(`\n== 最近运行`);
for (const r of report.lastRuns) {
  const err = r.error ? ` err=${r.error}` : "";
  console.log(
    `  ${pad(r.at, 20)}${pad(r.source, 22)}fetched ${pad(r.fetched, 4)}added ${pad(r.added, 4)}skipped ${pad(r.skipped, 4)}${err}`
  );
}

console.log(`\n== meta`);
for (const [key, value] of Object.entries(meta)) console.log(`  ${pad(key, 14)}${value}`);
console.log("");
