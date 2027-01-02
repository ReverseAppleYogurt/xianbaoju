#!/usr/bin/env node
/**
 * 微博商城链接存量回填：content 含 shop.sc.weibo.com 的 published 帖，
 * 三跳解析（蜘蛛 UA → 博主 union-click jdc → jda → 京东落地）后走既有京东转链
 * 生成我方佣金链，插入 post_links（provider='jd'，raw_url=微博商城原链）。
 *
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs                  # 默认 dry-run（只读零写库）
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs --apply         # 单事务整体写库
 *   node --experimental-strip-types scripts/weibo-shop-backfill.mjs --self-test                                     # :memory: 自建样本自测，不打网络
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs --limit=100     # 最多处理 N 帖
 *
 * 口径（仿 scripts/official-rank-dedupe-cleanup.mjs）：
 * - 幂等判据：post_links 已有同帖 raw_url（stripTrackingParams 归一化后相同）且 provider <> '' 的行
 *   就跳过——转链结果可能是既有行原地 UPDATE（affiliate-store 口径），不能插第二行。
 * - 只写 post_links，不写 posts（无 FTS 触发器链路，不需要 cjk_tokens 探针）。
 * - union-click / jda 中间链绝不落库：raw_url 是微博商城原链，target_url 是我方网关返回的推广链。
 * - 京东联盟未配置（JD_UNION_ENABLED=1 + 6 个必填项）时所有转链都会 failed，先打警告再继续。
 * - 蜘蛛 UA 是硬前提：微博若封蜘蛛 UA，第一跳会被挡到 passport.weibo.com SSO，
 *   解析失败只记 failed，不阻断、不写库。
 *
 * 摘要（末行单行 JSON）：{mode, posts, matched, resolved, converted, failed, skipped_already, busyRetries}
 *   posts = 扫描的 published 帖数；matched = 命中的微博商城原链数；
 *   resolved = 三跳解析成功（item/active 落地）数；converted = 计划/实际插入的 post_links 行数；
 *   failed = 解析或转链失败数；skipped_already = 已有 provider 行跳过数。
 */
import path from "node:path";
import { createRequire } from "node:module";

import { extractInboundUrls } from "../src/lib/inbound-links.ts";
import {
  convertJdShortLinks,
  createFetchTransport,
  readJdUnionConfig,
  stripTrackingParams,
} from "../src/lib/jd-union.ts";
import { isWeiboShopUrl, resolveWeiboShopLink } from "../src/lib/weibo-shop.ts";

process.umask(0o077);

const BUSY_MAX_RETRIES = 8;
const BUSY_BASE_MS = 250;
const LABEL_JD = "去京东购买";

const SELECT_POSTS = `
  SELECT p.id, p.title, p.content
  FROM posts p
  WHERE p.status = 'published'
    AND p.content LIKE '%shop.sc.weibo.com%'
  ORDER BY p.id ASC`;

const INSERT_LINK = `
  INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
  VALUES (?, ?, ?, ?, 0, 'jd')`;

const UPDATE_EMPTY_LINK = `
  UPDATE post_links SET target_url = ?, label = ?, provider = 'jd'
   WHERE id = ? AND provider = ''`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 真实网络解析/转链；self-test 用 stub deps 覆盖，不打网络 */
function defaultDeps() {
  return {
    resolve: (url) => resolveWeiboShopLink(url),
    // 2026-12-31 生产回填修正：convertJdShortLinks 默认 NOOP_TRANSPORT（零网络）且无
    // subUnionId 时网关必回 2001215（official-rank.ts:63 既有留痕）——必须注入真实
    // transport 与归因位 post_<id>（与 ingest/affiliate 同路）。
    convert: (landing, postId) =>
      convertJdShortLinks(landing, {
        transport: createFetchTransport(),
        subUnionId: `post_${postId}`,
      }),
  };
}

/** 正文里的微博商城原链（去重保序） */
function weiboUrlsOf(content) {
  const seen = new Set();
  const out = [];
  for (const raw of extractInboundUrls(String(content ?? ""), 64)) {
    if (!isWeiboShopUrl(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/** 该帖已有的 raw_url 归一化键 → {id, provider}（幂等判据 + 空 provider 行原地升级） */
function convertedRawKeys(db, postId) {
  const rows = db
    .prepare("SELECT id, raw_url, provider FROM post_links WHERE post_id = ?")
    .all(postId);
  const byKey = new Map();
  for (const row of rows) {
    const key = stripTrackingParams(String(row.raw_url ?? ""));
    if (!key) continue;
    const provider = String(row.provider ?? "");
    const prev = byKey.get(key);
    // 同键多行时优先 provider 非空行（已转链），否则保留首个空 provider 行供 UPDATE
    if (!prev || (!prev.provider && provider)) {
      byKey.set(key, { id: Number(row.id), provider });
    }
  }
  return byKey;
}

/**
 * 对一个已打开的 db 跑完整流程；dry-run 只读零写库。
 * deps.resolve(url) / deps.convert(landing, postId) 可注入（self-test stub）。
 */
async function runOnDb(db, apply, deps, limit) {
  const select =
    Number.isInteger(limit) && limit > 0 ? `${SELECT_POSTS} LIMIT ${limit}` : SELECT_POSTS;
  const posts = db.prepare(select).all();

  let matched = 0;
  let resolved = 0;
  let converted = 0;
  let failed = 0;
  let skippedAlready = 0;
  const plans = []; // { postId, rawUrl, targetUrl }
  const plannedKeys = new Set();

  for (const post of posts) {
    const keys = convertedRawKeys(db, post.id);
    for (const raw of weiboUrlsOf(post.content)) {
      matched += 1;
      const rawKey = stripTrackingParams(raw);
      if (keys.get(rawKey)?.provider) {
        skippedAlready += 1;
        continue;
      }
      const planKey = `${post.id}\0${rawKey}`;
      if (plannedKeys.has(planKey)) continue;
      plannedKeys.add(planKey);
      let landing = null;
      try {
        const r = await deps.resolve(raw);
        if (r?.ok && (r.kind === "item" || r.kind === "active")) {
          landing = r.landing;
        }
      } catch {
        landing = null;
      }
      if (!landing) {
        failed += 1;
        continue;
      }
      resolved += 1;
      let hit = null;
      try {
        const results = await deps.convert(landing, post.id);
        hit = (Array.isArray(results) ? results : []).find(
          (x) => x?.status === "converted" && x?.targetUrl && x?.rawUrl
        );
      } catch {
        hit = null;
      }
      if (!hit) {
        failed += 1;
        continue;
      }
      converted += 1;
      plans.push({ postId: post.id, rawUrl: rawKey, targetUrl: hit.targetUrl });
    }
  }

  let busyRetries = 0;
  if (apply && plans.length > 0) {
    const tx = db.transaction(() => {
      const inserted = new Set();
      const emptyRowsByPost = new Map();
      for (const plan of plans) {
        const key = `${plan.postId}\0${plan.rawUrl}`;
        if (inserted.has(key)) continue;
        inserted.add(key);
        let emptyRows = emptyRowsByPost.get(plan.postId);
        if (!emptyRows) {
          emptyRows = db
            .prepare("SELECT id, raw_url FROM post_links WHERE post_id = ? AND provider = ''")
            .all(plan.postId)
            .map((r) => ({
              id: Number(r.id),
              key: stripTrackingParams(String(r.raw_url ?? "")),
            }));
          emptyRowsByPost.set(plan.postId, emptyRows);
        }
        const upgrade = emptyRows.find((r) => r.key === plan.rawUrl);
        if (upgrade) {
          db.prepare(UPDATE_EMPTY_LINK).run(plan.targetUrl, LABEL_JD, upgrade.id);
        } else {
          db.prepare(INSERT_LINK).run(plan.postId, plan.rawUrl, plan.targetUrl, LABEL_JD);
        }
      }
      return plans.length;
    });
    let attempt = 0;
    for (;;) {
      try {
        tx();
        break;
      } catch (err) {
        if (String(err?.code ?? "").includes("SQLITE_BUSY") && attempt < BUSY_MAX_RETRIES) {
          attempt += 1;
          busyRetries = attempt;
          await sleep(BUSY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
    }
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    posts: posts.length,
    matched,
    resolved,
    converted,
    failed,
    skipped_already: skippedAlready,
    busyRetries,
  };
  console.log(JSON.stringify(summary));
  return summary;
}

function printUsage() {
  console.log(`用法：
  node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs                # 默认 dry-run（零写库，readonly）
  node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-shop-backfill.mjs --apply        # 单事务整体写库
  node --experimental-strip-types scripts/weibo-shop-backfill.mjs --self-test                                    # :memory: 自测（stub，不打网络）

参数：
  --apply       真正写库；缺省为 dry-run
  --limit=N     最多扫描 N 帖（正整数）
  --self-test   :memory: 自建样本，验证解析/转链/幂等/事务回滚，不碰真实库、不打网络
  --help        显示本帮助

环境：
  DB_PATH       SQLite 路径，缺省 data/zhxb.db（相对当前工作目录）
  京东联盟凭据   JD_UNION_ENABLED=1 + JD_UNION_APP_KEY/APP_SECRET/PID/SITE_ID/POSITION_ID/API_URL

退出码：0 成功（含 converted=0）；1 DB 不存在 / 自测失败；2 未知参数。
输出：末行单行 JSON 摘要 {mode, posts, matched, resolved, converted, failed, skipped_already, busyRetries}。`);
}

/* ------------------------------ 自测 ------------------------------ */

function createTestDb() {
  const require = createRequire(import.meta.url);
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', price REAL, status TEXT NOT NULL DEFAULT 'published',
      source_name TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '', platform TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '直达链接',
      clicks INTEGER NOT NULL DEFAULT 0, provider TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO channels (slug, name) VALUES ('weibo', '微博线报')").run();
  return db;
}

function insertPost(db, { title, content }) {
  return Number(
    db
      .prepare(
        "INSERT INTO posts (channel_id, title, content, status, source_name, fingerprint, created_at) VALUES (1, ?, ?, 'published', '测试源', ?, '2026-12-31 08:00:00')"
      )
      .run(title, content, `test|${title}`).lastInsertRowid
  );
}

const SHOP_A = "https://shop.sc.weibo.com/h5/goods/index?iid=1111111111";
const SHOP_B = "https://shop.sc.weibo.com/h5/goods/index?iid=2222222222";
const SHOP_C = "https://shop.sc.weibo.com/h5/goods/index?iid=3333333333";
const SHOP_D = "https://shop.sc.weibo.com/h5/goods/index?iid=4444444444";
const ITEM_LANDING = "https://item.jd.com/10162324507361.html";
const PROMO = "https://union.click.jd.com/our-promo";

/** self-test stub：不打网络。A→item 落地转链成功；B 解析失败；C 已有 provider 行；D 转链失败 */
function stubDeps() {
  return {
    resolve: async (url) => {
      if (url === SHOP_A) return { ok: true, kind: "item", landing: ITEM_LANDING };
      return { ok: false, reason: "stub_fail" };
    },
    convert: async (landing) => {
      if (landing === ITEM_LANDING) {
        return [{ rawUrl: landing, status: "converted", targetUrl: PROMO }];
      }
      return [{ rawUrl: landing, status: "unresolved" }];
    },
  };
}

function linkRows(db) {
  return db
    .prepare("SELECT post_id, raw_url, target_url, label, provider FROM post_links ORDER BY id")
    .all();
}

async function selfTest() {
  const failures = [];
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` :: ${detail}` : ""}`);
    if (!ok) failures.push(name);
  };

  const db = createTestDb();
  insertPost(db, { title: "微博商城A", content: `拍这个 ${SHOP_A} 速冲` }); // id 1 → 转链成功
  insertPost(db, { title: "微博商城B", content: `拍这个 ${SHOP_B} 速冲` }); // id 2 → 解析失败
  insertPost(db, { title: "微博商城C", content: `拍这个 ${SHOP_C} 速冲` }); // id 3 → 已有 provider 行跳过
  insertPost(db, { title: "微博商城D", content: `拍这个 ${SHOP_D} 速冲` }); // id 4 → 转链失败
  db.prepare(
    "INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider) VALUES (3, ?, 'https://union.click.jd.com/existing', '去京东购买', 0, 'jd')"
  ).run(SHOP_C);

  const deps = stubDeps();

  // dry-run：零写库
  const before = JSON.stringify(linkRows(db));
  const dry = await runOnDb(db, false, deps);
  check(
    "dry-run 摘要 {posts:4, matched:4, resolved:1, converted:1, failed:2, skipped_already:1}",
    dry.posts === 4 &&
      dry.matched === 4 &&
      dry.resolved === 1 &&
      dry.converted === 1 &&
      dry.failed === 2 &&
      dry.skipped_already === 1,
    JSON.stringify(dry)
  );
  check("dry-run 零写库", JSON.stringify(linkRows(db)) === before);

  // apply：插入 1 行 provider='jd'、raw_url=微博商城原链
  const applied = await runOnDb(db, true, deps);
  check(
    "apply converted=1",
    applied.converted === 1 && applied.mode === "apply",
    JSON.stringify(applied)
  );
  const rows = linkRows(db);
  check("apply 后 post_links 共 2 行", rows.length === 2, JSON.stringify(rows));
  const inserted = rows.find((r) => r.post_id === 1);
  check(
    "插入行 raw_url=微博商城原链（union-click/jda 中间链不落库）、provider='jd'",
    inserted &&
      inserted.raw_url === stripTrackingParams(SHOP_A) &&
      inserted.target_url === PROMO &&
      inserted.provider === "jd" &&
      inserted.label === LABEL_JD,
    JSON.stringify(inserted)
  );

  // 幂等：再 apply 一轮，全部 skipped_already，converted=0，无重复行
  const idem = await runOnDb(db, true, deps);
  check(
    "幂等：第二轮 converted=0、skipped_already=2（C 原有 + A 已补）",
    idem.converted === 0 && idem.skipped_already === 2,
    JSON.stringify(idem)
  );
  check("幂等：行数不变（无重复插入）", linkRows(db).length === 2, JSON.stringify(linkRows(db)));

  // 事务回滚注入：INSERT_LINK 在事务内对 post 5 抛错 → 整体回滚零写入
  insertPost(db, { title: "微博商城E", content: `拍这个 ${SHOP_A} 再冲` }); // id 5（同 A 落地）
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    const stmt = origPrepare(sql, ...args);
    if (sql === INSERT_LINK) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...a) => {
        if (a[0] === 5) throw new Error("injected rollback");
        return origRun(...a);
      };
    }
    return stmt;
  };
  let threw = false;
  try {
    await runOnDb(db, true, deps);
  } catch {
    threw = true;
  }
  db.prepare = origPrepare;
  check("事务回滚注入：apply 抛错冒泡", threw);
  check(
    "事务回滚注入：post_links 行数不变（E 未写入）",
    linkRows(db).length === 2 && !linkRows(db).some((r) => r.post_id === 5),
    JSON.stringify(linkRows(db))
  );

  // --limit 只扫前 N 帖
  const limited = await runOnDb(db, false, deps, 1);
  check(
    "--limit=1 只扫 1 帖",
    limited.posts === 1 && limited.matched === 1,
    JSON.stringify(limited)
  );

  // P2-8：同 raw_url 已有 provider='' 行时原地 UPDATE 升级，不新增行
  const upgradeDb = createTestDb();
  insertPost(upgradeDb, { title: "空provider升级", content: `拍这个 ${SHOP_A} 速冲` }); // id 1
  upgradeDb
    .prepare(
      "INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider) VALUES (1, ?, '', '直达链接', 0, '')"
    )
    .run(SHOP_A);
  const upgraded = await runOnDb(upgradeDb, true, deps);
  const upgradedRows = linkRows(upgradeDb);
  check(
    "P2-8 已有 provider='' 同行原地升级为 provider='jd' 且不增行",
    upgraded.converted === 1 &&
      upgradedRows.length === 1 &&
      upgradedRows[0].raw_url === stripTrackingParams(SHOP_A) &&
      upgradedRows[0].target_url === PROMO &&
      upgradedRows[0].provider === "jd" &&
      upgradedRows[0].label === LABEL_JD,
    JSON.stringify({ upgraded, upgradedRows })
  );
  upgradeDb.close();

  // P2-8：同帖重复商城链（归一化后同键）只生成 1 行
  const dupDb = createTestDb();
  insertPost(dupDb, {
    title: "同帖重复链",
    content: `拍这个 ${SHOP_A} 和 ${SHOP_A}&utm_source=x 速冲`,
  });
  const dup = await runOnDb(dupDb, true, deps);
  const dupRows = linkRows(dupDb);
  check(
    "P2-8 同帖重复链只生成 1 行",
    dup.matched === 2 &&
      dup.converted === 1 &&
      dupRows.length === 1 &&
      dupRows[0].raw_url === stripTrackingParams(SHOP_A) &&
      dupRows[0].provider === "jd",
    JSON.stringify({ dup, dupRows })
  );
  dupDb.close();

  console.log(failures.length === 0 ? "SELF-TEST OK" : `SELF-TEST FAILED: ${failures.join("; ")}`);
  db.close();
  return failures.length === 0 ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const help = argv.includes("--help");
  const selfTestFlag = argv.includes("--self-test");
  let limit = null;
  const known = new Set(["--apply", "--help", "--self-test"]);
  for (const arg of argv) {
    const m = /^--limit=(\d+)$/.exec(arg);
    if (m) {
      limit = Number(m[1]);
      known.add(arg);
    }
  }
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    console.error(`[weibo-shop-backfill] 未知参数：${unknown.join(" ")}（用 --help 查看用法）`);
    process.exit(2);
  }
  if (help) {
    printUsage();
    process.exit(0);
  }
  if (selfTestFlag) process.exit(await selfTest());

  const file = path.resolve(process.cwd(), process.env.DB_PATH ?? path.join("data", "zhxb.db"));
  const require = createRequire(import.meta.url);
  const Database = require("better-sqlite3");
  let db;
  try {
    db = new Database(file, { readonly: !apply, fileMustExist: true });
  } catch (err) {
    console.error(`[weibo-shop-backfill] 无法打开数据库：${file} :: ${err.message}`);
    process.exit(1);
  }
  // 线上库与 web 进程共用：写库撞锁会 SQLITE_BUSY，必须设 busy_timeout（affiliate.md 已知坑）
  db.pragma("busy_timeout = 10000");
  if (!readJdUnionConfig()) {
    console.error(
      "[weibo-shop-backfill] 警告：京东联盟未配置（JD_UNION_ENABLED=1 + 必填项），转链将全部 failed"
    );
  }
  try {
    await runOnDb(db, apply, defaultDeps(), limit);
  } finally {
    db.close();
  }
}

await main();
