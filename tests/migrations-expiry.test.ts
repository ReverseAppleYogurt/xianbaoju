import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// PERF-01 的 idx_stat_events_kind_time 用例未列入 package.json scripts.test（信任根不可改），
// 并入本文件让 npm test 实际执行；独立文件 tests/perf-indexes.test.ts 保留供定向运行。
import "./perf-indexes.test.ts";
// ING-01 回归同理：package.json scripts.test 为信任根，本文件不设 DB_PATH、不静态导入 db.ts，
// 挂载独立测试文件让 npm test 覆盖 deletePost 与 deleted_fingerprints 同事务写入。
import "./delete-post-fingerprint.test.ts";
// 站点二维码契约同理：独立文件不列入 package.json scripts.test 信任根，挂到本入口保证 npm test 实际执行。
import "./site-qr.test.ts";
// 便捷分享 / 失效识别 / 展示层去重同理：挂到本入口保证 npm test 实际执行。
import "./convenience-dedupe.test.ts";
// 2026-12-27 流量提升批次（OG 位图、可发现性、站内链接、RSS/SWR、UTM、robots 抓取预算）：
// scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./traffic-og.test.ts";
import "./traffic-discovery.test.ts";
import "./traffic-internal-links.test.ts";
import "./traffic-rss.test.ts";
import "./traffic-utm.test.ts";
import "./traffic-robots.test.ts";
// #57/#58 蓝绿部署探针/备份预算静态不变量同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./cd-probe-backup-budget.test.ts";
// SEO 关键词与评论/活动 JSON-LD 契约同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./seo-keywords.test.ts";
// 六通道推送分发 / Web Push 订阅与 /push 文案契约同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./push-channels.test.ts";
// 免打扰时段与同类消息合并策略同理：挂到本入口保证 npm test 实际执行。
import "./push-policy.test.ts";
import "./push-copy.test.ts";
// /about 与 /about/terms 免责声明文案契约同理：挂到本入口保证 npm test 实际执行。
import "./disclaimer-copy.test.ts";
// 三平台官方联盟榜单（京东/淘宝/拼多多）采集、排序、推广链与文案契约同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./official-rank.test.ts";
// 软导航契约（频道/帖子页语义 key + admin blank 链接 rel）同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./ui-softnav-contract.test.ts";
// cjx8 数据保护（机读出口剔除 cjx8 源帖、页面不受影响）同理：挂到本入口保证 npm test 实际执行。
import "./cjx8-source-guard.test.ts";
// 灯箱缩放契约（初始 fit-width 不小于内嵌、点击放大/还原、顶对齐、防拖误触）同理：挂到本入口。
import "./lightbox-zoom.test.ts";
// 微博商城转链（weibo-shop）回归同理：scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./weibo-shop.test.ts";
// 2027-01-01 扫描修复卫生回归（parseStamp 时分秒/实体解码/推送端点/榜单 nowMs/健康探针 fail-closed）同理。
import "./scan-hygiene.test.ts";
// 2027-01-01 扫描修复 Web 契约（验证码退避 subject/搜索 q 截断/频道页降级/feed 定时器清理）同理。
import "./scan-web-contract.test.ts";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";
import type { Database } from "sql.js";

/**
 * v21/v22（posts.expires_at / expiry_confidence）迁移的幂等性。
 *
 * 背景：2026-11-26 线上实测 posts 表没有 expires_at，过期清理机制实际不存在。
 * 这两条迁移给老库补列 + 部分索引；新库由 schema.ts 直接建好，guard 应返回 true 跳过 SQL
 * （迁移引擎对重复列会抛错让启动失败）。
 *
 * 必须用 openDatabase 的 sql.js 兼容层：guard 里是 `db.run("SELECT ...")`，
 * 原生 better-sqlite3 对返回行的语句会抛错，测出来的 guard 行为与生产不一致。
 */

function migration(version: number) {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`缺少 v${version} 迁移`);
  return m;
}

/** 老库：v20 时的 posts（没有 expires_at / expiry_confidence） */
function oldDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    image TEXT NOT NULL DEFAULT '',
    source_name TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    price REAL,
    price_flag TEXT NOT NULL DEFAULT '',
    coupon TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'published',
    is_pinned INTEGER NOT NULL DEFAULT 0,
    is_ad INTEGER NOT NULL DEFAULT 0,
    hot INTEGER NOT NULL DEFAULT 0,
    pv INTEGER NOT NULL DEFAULT 0,
    published_at TEXT NOT NULL,
    fingerprint TEXT UNIQUE,
    created_at TEXT NOT NULL)`);
  return db;
}

function columnNames(db: SqlJsCompat): string[] {
  const res = db.exec("PRAGMA table_info(posts)");
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function indexNames(db: SqlJsCompat): string[] {
  const res = db.exec("PRAGMA index_list(posts)");
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

test("v21 给老库补 expires_at 并建部分索引，默认空串", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  assert.ok(columnNames(db).includes("expires_at"));
  assert.ok(indexNames(db).includes("idx_posts_expiry"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT expires_at FROM posts");
  assert.equal(String(res[0].values[0][0]), "");
  db.close();
});

test("v22 给老库补 expiry_confidence，默认 0", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  assert.ok(columnNames(db).includes("expiry_confidence"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT expiry_confidence FROM posts");
  assert.equal(Number(res[0].values[0][0]), 0);
  db.close();
});

test("v23 补失效评分三列 + 部分索引，默认 0/空", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  for (const sql of migration(23).sql) db.run(sql);
  const names = columnNames(db);
  assert.ok(names.includes("invalid_score"));
  assert.ok(names.includes("invalid_reason"));
  assert.ok(names.includes("invalid_checked_at"));
  assert.ok(indexNames(db).includes("idx_posts_invalid"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT invalid_score, invalid_reason, invalid_checked_at FROM posts");
  assert.equal(Number(res[0].values[0][0]), 0);
  assert.equal(String(res[0].values[0][1]), "");
  assert.equal(String(res[0].values[0][2]), "");
  db.close();
});

test("guard：新库已有列时返回 true（跳过 SQL，避免 duplicate column 启动失败）", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  assert.equal(migration(21).guard?.(db as never), true);
  assert.equal(migration(22).guard?.(db as never), true);
  db.close();
});

test("guard：老库缺列时返回 false（必须执行 ALTER）", () => {
  const db = oldDb();
  assert.equal(migration(21).guard?.(db as never), false);
  assert.equal(migration(22).guard?.(db as never), false);
  db.close();
});

test("全新库：SCHEMA_SQL + runMigrations + POST_DEFAULTS_INDEX_SQL 后过期/失效索引都在", async () => {
  // 复刻 db.ts:114/124/129/131 的真实调用顺序。全新库由 SCHEMA_SQL 直接建好
  // expires_at/invalid_score，v21/v23 的 guard 会返回 true 跳过整条 sql 数组
  // （含 CREATE INDEX），故两个部分索引只能由 POST_DEFAULTS_INDEX_SQL 兜底建出。
  const db = openDatabase(":memory:");
  db.run(SCHEMA_SQL);
  await runMigrations(db as unknown as Database);
  // 生产在 POST_DEFAULTS_INDEX_SQL 前还调用 ensureDefaults 补 post_links 两列；
  // defaults.ts 含无扩展名 import 无法被 --experimental-strip-types 直接加载，
  // 这里等价补列，保证本段索引 SQL 面对的表结构与生产一致。
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.run(POST_DEFAULTS_INDEX_SQL);
  const names = indexNames(db);
  assert.ok(names.includes("idx_posts_expiry"));
  assert.ok(names.includes("idx_posts_invalid"));
  db.close();
});

function triggerNames(db: SqlJsCompat): string[] {
  const res = db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger'");
  if (!res.length) return [];
  return res[0].values.map((v) => String(v[0]));
}

/** 模拟 v43 之前的老库：完整 SCHEMA_SQL 去掉 posts.monetizable 列 */
function legacyMonetizableDb(): SqlJsCompat {
  const legacy = SCHEMA_SQL.replace(/^\s*monetizable INTEGER NOT NULL DEFAULT 0,?\r?\n/m, "");
  assert.notEqual(legacy, SCHEMA_SQL, "SCHEMA_SQL 应包含 posts.monetizable 列");
  const db = openDatabase(":memory:");
  db.raw.exec(legacy);
  return db;
}

test("v43：老库回填 monetizable（仅 provider 非空置 1），迁移幂等且补索引/触发器", async () => {
  const db = legacyMonetizableDb();
  assert.equal(columnNames(db).includes("monetizable"), false, "老库初始不应有 monetizable");
  db.run(
    `INSERT INTO posts (id, channel_id, title, published_at, created_at) VALUES
       (1, 1, '有转链', '2026-12-16 08:00:00', '2026-12-16 08:00:00'),
       (2, 1, '只有原链', '2026-12-16 10:00:00', '2026-12-16 10:00:00'),
       (3, 1, '无链接', '2026-12-16 09:00:00', '2026-12-16 09:00:00')`
  );
  db.run(
    `INSERT INTO post_links (post_id, raw_url, target_url, provider) VALUES
       (1, 'https://u.jd.com/a', 'https://union-click.jd.com/a', 'jd'),
       (2, 'https://item.jd.com/2.html', 'https://item.jd.com/2.html', '')`
  );

  const m = migration(43);
  assert.equal(m.name, "posts_monetizable");
  assert.equal(m.guard?.(db as never), false, "老库缺列时 guard 必须返回 false");
  const first = await runMigrations(db as unknown as Database);
  assert.ok(first.applied.includes(43), "老库应应用 v43");
  assert.equal(m.guard?.(db as never), true, "迁移后 guard 应返回 true");
  assert.ok(columnNames(db).includes("monetizable"));

  const res = db.exec("SELECT id, monetizable FROM posts ORDER BY id");
  assert.deepEqual(
    res[0].values.map((row) => [Number(row[0]), Number(row[1])]),
    [
      [1, 1],
      [2, 0],
      [3, 0],
    ],
    "provider 非空回填 1，provider='' 与无链接保持 0"
  );
  const second = await runMigrations(db as unknown as Database);
  assert.deepEqual(second.applied, [], "二次执行 runMigrations 必须幂等");

  // 生产在 POST_DEFAULTS_INDEX_SQL 前还会补 post_links 两列（见 db.ts / defaults.ts）
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.run(POST_DEFAULTS_INDEX_SQL);
  const names = indexNames(db);
  for (const name of [
    "idx_posts_status_pin_mon",
    "idx_posts_channel_pin_mon",
    "idx_posts_status_id",
  ]) {
    assert.ok(names.includes(name), `缺少索引 ${name}`);
  }
  for (const name of ["post_links_mon_ai", "post_links_mon_au", "post_links_mon_ad"]) {
    assert.ok(triggerNames(db).includes(name), `缺少触发器 ${name}`);
  }

  // 迁移路径：索引让默认排序不再出现 TEMP B-TREE，且 monetizable 优先于发布时间
  const order = db.exec(
    `SELECT id FROM posts WHERE status = 'published'
      ORDER BY is_pinned DESC, monetizable DESC, published_at DESC, id DESC`
  );
  assert.deepEqual(
    order[0].values.map((row) => Number(row[0])),
    [1, 2, 3],
    "有转链的老帖排在普通新帖之前，组内按发布时间倒序"
  );
  const plan = db.exec(
    `EXPLAIN QUERY PLAN SELECT p.id FROM posts p JOIN channels c ON c.id = p.channel_id
      WHERE p.status = 'published'
      ORDER BY p.is_pinned DESC, p.monetizable DESC, p.published_at DESC, p.id DESC
      LIMIT 50 OFFSET 0`
  );
  const planText = plan[0].values.map((row) => String(row[row.length - 1])).join("\n");
  assert.doesNotMatch(planText, /USE TEMP B-TREE/, planText);
  assert.match(planText, /idx_posts_status_pin_mon/, planText);

  // 老库迁移后触发器同样生效：清空 provider 立即回落 0
  db.run("UPDATE post_links SET provider = '' WHERE post_id = 1");
  const after = db.exec("SELECT monetizable FROM posts WHERE id = 1");
  assert.equal(Number(after[0].values[0][0]), 0);
  db.close();
});

test("全新库：SCHEMA_SQL 自带 monetizable，v43 guard 为 true，POST_DEFAULTS 建出索引/触发器", async () => {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  assert.ok(columnNames(db).includes("monetizable"), "新库 posts 应有 monetizable 列");
  assert.equal(migration(43).guard?.(db as never), true, "新库 guard 应跳过 ALTER");
  const res = await runMigrations(db as unknown as Database);
  assert.deepEqual(res.applied.length > 0, true);
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.run(POST_DEFAULTS_INDEX_SQL);
  const names = indexNames(db);
  for (const name of [
    "idx_posts_status_pin_mon",
    "idx_posts_channel_pin_mon",
    "idx_posts_status_id",
  ]) {
    assert.ok(names.includes(name), `缺少索引 ${name}`);
  }
  for (const name of ["post_links_mon_ai", "post_links_mon_au", "post_links_mon_ad"]) {
    assert.ok(triggerNames(db).includes(name), `缺少触发器 ${name}`);
  }
  db.close();
});

test("测试隔离契约：perf-indexes 的 PERF-D 在测试体里改 process.env.DB_PATH 后必须在 finally 恢复", () => {
  // node --test 的 TS 文件在同进程内顺序执行且共享 process.env：测试体里改 DB_PATH 不恢复，
  // 同进程后跑的文件（本入口挂入的 delete-post-fingerprint）freshDb 的 rm+reopen 会全部
  // 落在该文件的已删 tmp 路径上，旧数据「复活」假红（2026-12-31 CI 实测，PERF-D 引入）。
  // 这里用源码契约锚定恢复动作，回归即红。
  const source = fs.readFileSync(new URL("./perf-indexes.test.ts", import.meta.url), "utf8");
  assert.match(source, /const prevDbPath = process\.env\.DB_PATH;/, "PERF-D 必须先保存 prevDbPath");
  assert.match(
    source,
    /process\.env\.DB_PATH = prevDbPath;/,
    "PERF-D 的 finally 必须恢复 process.env.DB_PATH"
  );
  assert.match(
    source,
    /process\.env\.DB_PATH = prevDbPath;[\s\S]{0,200}fs\.rmSync\(tmpDir/,
    "恢复必须先于 tmp 清理"
  );
});

// #66：行为加固断言锚（备份 0600 / affiliate 写失败 exit 1 / 订阅退订限流 429）同理，
// scripts.test 为信任根不可改，挂到本入口保证 npm test 实际执行。
import "./behavior-hardening.test.ts";
