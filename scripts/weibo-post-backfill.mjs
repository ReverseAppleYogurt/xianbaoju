#!/usr/bin/env node
/**
 * 微博正文 permalink 保守补链存量回填：content 含 weibo.com/<uid>/<bid> 或 m.weibo.cn/detail/<id>
 * 的 published 帖，用蜘蛛 UA 读 SSR 正文并仅展开 active 京东活动落地，再走既有京东转链生成
 * 我方佣金链，插入 post_links（provider='jd'，raw_url=weibo.com/<uid>/<bid>）。
 *
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-post-backfill.mjs                  # 默认 dry-run（只读零写库）
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-post-backfill.mjs --apply         # 单事务整体写库
 *   node --experimental-strip-types scripts/weibo-post-backfill.mjs --self-test                                     # :memory: stub 自测，不打网络
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-post-backfill.mjs --limit=100     # 最多处理 N 帖
 *
 * 口径（仿 scripts/weibo-shop-backfill.mjs）：
 * - 幂等判据：post_links 已有同帖 raw_url（stripTrackingParams 归一化后相同）且 provider <> '' 的行即跳过；
 * - 只写 post_links，不写 posts（不改正文原文，无需 FTS 触发器链路）；
 * - 中间链（m.weibo.cn/detail、sinaurl、sclick、union-click/jdc、t.cn）绝不落库：
 *   raw_url 是 weibo.com/<uid>/<bid> permalink，target_url 是我方网关返回的推广链；
 * - 按 bid 去重缓存解析（近 30 天 126 个唯一 base62 bid），同一 bid 只 SSR 一次；
 * - 淘宝券/纯口令/SKU/item.jd.com/jd-other 一律静默 skip，不写库。
 *
 * 摘要（末行单行 JSON）：
 *   {mode, posts, matched, resolved, converted, failed_resolve, failed_convert,
 *    skip_sku, skip_taobao, skip_no_url, skipped_already, busyRetries, cacheHits}
 */
import path from "node:path";
import { createRequire } from "node:module";

import {
  convertJdShortLinks,
  createFetchTransport,
  readJdUnionConfig,
  stripTrackingParams,
} from "../src/lib/jd-union.ts";
import { extractWeiboPostLinks, resolveWeiboPostCandidates } from "../src/lib/weibo-post-link.ts";

process.umask(0o077);

const BUSY_MAX_RETRIES = 8;
const BUSY_BASE_MS = 250;
const LABEL_JD = "去京东购买";

const SELECT_POSTS = `
  SELECT p.id, p.title, p.content
  FROM posts p
  WHERE p.status = 'published'
    AND (p.content LIKE '%weibo.com/%' OR p.content LIKE '%m.weibo.cn/detail/%')
  ORDER BY p.id ASC`;

const INSERT_LINK = `
  INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
  VALUES (?, ?, ?, ?, 0, 'jd')`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 真实网络解析/转链；self-test 用 stub deps 覆盖，不打网络 */
function defaultDeps() {
  return {
    resolve: (links, opts) => resolveWeiboPostCandidates(links, opts),
    // 必须注入真实 transport 与归因位 post_<id>（与 ingest/affiliate/weibo-shop-backfill 同路）
    convert: (landing, postId) =>
      convertJdShortLinks(landing, {
        transport: createFetchTransport(),
        subUnionId: `post_${postId}`,
      }),
  };
}

/** bid 去重缓存键：weibo.com/<uid>/<bid> 与 m.weibo.cn/detail/<bid> 归到同一 bid */
function bidOf(link) {
  const m = /\/([A-Za-z0-9]{9})(?:\/|$|\?)/.exec(String(link ?? ""));
  return m ? m[1] : String(link);
}

/** 该帖已有的「已转链」raw_url 归一化集合（幂等判据） */
function convertedRawKeys(db, postId) {
  const rows = db.prepare("SELECT raw_url, provider FROM post_links WHERE post_id = ?").all(postId);
  const keys = new Set();
  for (const row of rows) {
    if (String(row.provider ?? "") === "") continue;
    const key = stripTrackingParams(String(row.raw_url ?? ""));
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * 对一个已打开的 db 跑完整流程；dry-run 只读零写库。
 * deps.resolve(links, opts) / deps.convert(landing, postId) 可注入（self-test stub）。
 */
async function runOnDb(db, apply, deps, limit) {
  const select =
    Number.isInteger(limit) && limit > 0 ? `${SELECT_POSTS} LIMIT ${limit}` : SELECT_POSTS;
  const posts = db.prepare(select).all();

  const summary = {
    posts: posts.length,
    matched: 0,
    resolved: 0,
    converted: 0,
    failed_resolve: 0,
    failed_convert: 0,
    skip_sku: 0,
    skip_taobao: 0,
    skip_no_url: 0,
    skipped_already: 0,
    busyRetries: 0,
    cacheHits: 0,
  };
  const plans = []; // { postId, rawUrl, targetUrl }
  // (post_id, stripTrackingParams(raw_url)) 去重：同帖重复 permalink 或同 bid 多 active 落地只保留首条 plan
  const plannedKeys = new Set();
  const bidCache = new Map(); // bid -> { landings: Map<active, permalink>, stats }

  for (const post of posts) {
    const keys = convertedRawKeys(db, post.id);
    const links = extractWeiboPostLinks(post.content);
    for (const link of links) {
      summary.matched += 1;
      const bid = bidOf(link);
      let cached = bidCache.get(bid);
      if (cached) {
        summary.cacheHits += 1;
      } else {
        try {
          cached = await deps.resolve([link], {});
        } catch {
          cached = { landings: new Map(), stats: {} };
        }
        bidCache.set(bid, cached);
        const stats = cached.stats ?? {};
        for (const field of ["failed_resolve", "skip_sku", "skip_taobao", "skip_no_url"]) {
          summary[field] += Number(stats[field] ?? 0);
        }
      }
      const landings = cached?.landings ?? new Map();
      if (landings.size === 0) continue;
      summary.resolved += landings.size;
      // 当前帖对应的 permalink：weibo.com 形态用帖内原链，m.weibo.cn/detail 用解析归一化结果
      const canonical = /^https:\/\/weibo\.com\//i.test(link) ? link : [...landings.values()][0];
      if (!canonical || !/^https:\/\/weibo\.com\/\d{5,12}\/[A-Za-z0-9]{9}$/i.test(canonical)) {
        summary.skip_no_url += 1;
        continue;
      }
      const rawUrl = stripTrackingParams(canonical);
      const planKey = `${post.id}\0${rawUrl}`;
      if (keys.has(rawUrl)) {
        summary.skipped_already += 1;
        continue;
      }
      if (plannedKeys.has(planKey)) {
        continue;
      }
      for (const landing of landings.keys()) {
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
          summary.failed_convert += 1;
          continue;
        }
        // 同帖同一 permalink 只保留首个 active 落地结果（重复 link / 同 bid 多 active 落地均不重复入库）
        if (plannedKeys.has(planKey)) continue;
        plannedKeys.add(planKey);
        summary.converted += 1;
        plans.push({
          postId: post.id,
          rawUrl,
          targetUrl: hit.targetUrl,
        });
      }
    }
  }

  if (apply && plans.length > 0) {
    const tx = db.transaction(() => {
      const inserted = new Set();
      for (const plan of plans) {
        const key = `${plan.postId}\0${stripTrackingParams(plan.rawUrl)}`;
        if (inserted.has(key)) continue;
        inserted.add(key);
        db.prepare(INSERT_LINK).run(plan.postId, plan.rawUrl, plan.targetUrl, LABEL_JD);
      }
      return inserted.size;
    });
    let attempt = 0;
    for (;;) {
      try {
        tx();
        break;
      } catch (err) {
        if (String(err?.code ?? "").includes("SQLITE_BUSY") && attempt < BUSY_MAX_RETRIES) {
          attempt += 1;
          summary.busyRetries = attempt;
          await sleep(BUSY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
    }
  }

  const out = { mode: apply ? "apply" : "dry-run", ...summary };
  console.log(JSON.stringify(out));
  return out;
}

function printUsage() {
  console.log(`用法：
  node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-post-backfill.mjs                # 默认 dry-run（零写库，readonly）
  node --experimental-strip-types --env-file-if-exists=.env.local scripts/weibo-post-backfill.mjs --apply        # 单事务整体写库
  node --experimental-strip-types scripts/weibo-post-backfill.mjs --self-test                                    # :memory: 自测（stub，不打网络）

参数：
  --apply       真正写库；缺省为 dry-run
  --limit=N     最多扫描 N 帖（正整数）
  --self-test   :memory: 自建样本，验证解析/转链/幂等/事务回滚/bid 缓存，不碰真实库、不打网络
  --help        显示本帮助

环境：
  DB_PATH       SQLite 路径，缺省 data/zhxb.db（相对当前工作目录）
  京东联盟凭据   JD_UNION_ENABLED=1 + JD_UNION_APP_KEY/APP_SECRET/PID/SITE_ID/POSITION_ID/API_URL

退出码：0 成功（含 converted=0）；1 DB 不存在 / 自测失败；2 未知参数。
输出：末行单行 JSON 摘要 {mode, posts, matched, resolved, converted, failed_resolve, failed_convert, skip_sku, skip_taobao, skip_no_url, skipped_already, busyRetries, cacheHits}。`);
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
        "INSERT INTO posts (channel_id, title, content, status, source_name, fingerprint, created_at) VALUES (1, ?, ?, 'published', '测试源', ?, '2027-01-01 08:00:00')"
      )
      .run(title, content, `test|${title}`).lastInsertRowid
  );
}

const POST_A = "https://weibo.com/3194506490/RulMKfe1f";
const POST_B = "https://weibo.com/6672381888/PtAbqDWSq";
const POST_C = "https://weibo.com/5748988380/R162elnfp";
const POST_D = "https://weibo.com/2794284831/Rv7XLhS4y";
const POST_E = "https://weibo.com/2794284831/RulCG9pFm";
const ACTIVE_LANDING = "https://pro.m.jd.com/mall/active/3A1B2C/index.html";
const SKU_LANDING = "https://item.jd.com/10162324507361.html";
const PROMO = "https://union.click.jd.com/our-promo";

/** self-test stub：不打网络；按 bid 返回 active/淘宝券/无 URL/SKU/转链失败 */
function stubDeps() {
  const calls = [];
  return {
    calls,
    resolve: async (links) => {
      const link = links[0] ?? "";
      calls.push(link);
      const landings = new Map();
      const stats = {
        failed_resolve: 0,
        skip_sku: 0,
        skip_taobao: 0,
        skip_no_url: 0,
      };
      if (link === POST_A) landings.set(ACTIVE_LANDING, POST_A);
      else if (link === POST_D) stats.skip_taobao += 1;
      else if (link === POST_C) stats.skip_no_url += 1;
      else if (link === POST_E) {
        landings.set(SKU_LANDING, POST_E);
        stats.skip_sku += 1;
      } else stats.failed_resolve += 1;
      return { landings, stats };
    },
    convert: async (landing, postId) => {
      if (landing === ACTIVE_LANDING && postId !== 7) {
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
  insertPost(db, { title: "A-active", content: `领券 ${POST_A} 速冲` }); // 1 → converted
  insertPost(db, { title: "B-fail", content: `无内容 ${POST_B}` }); // 2 → failed_resolve
  insertPost(db, { title: "C-nourl", content: `纯口令 ${POST_C}` }); // 3 → skip_no_url
  insertPost(db, { title: "D-taobao", content: `淘宝券 ${POST_D}` }); // 4 → skip_taobao
  insertPost(db, { title: "E-already", content: `已有行 ${POST_E}` }); // 5 → skipped_already
  insertPost(db, { title: "F-active-dup-bid", content: `同 bid 再发 ${POST_A}` }); // 6 → 同 bid 缓存命中
  insertPost(db, { title: "G-convert-fail", content: `转链失败 ${POST_A}` }); // 7 → failed_convert
  db.prepare(
    "INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider) VALUES (5, ?, 'https://union.click.jd.com/existing', '去京东购买', 0, 'jd')"
  ).run(POST_E);

  const deps = stubDeps();

  // dry-run：零写库，bid 缓存只解析一次（RulMKfe1f 在 1/6/7 三帖复用）
  const before = JSON.stringify(linkRows(db));
  const dry = await runOnDb(db, false, deps);
  check(
    "dry-run 摘要拆分计数",
    dry.posts === 7 &&
      dry.matched === 7 &&
      dry.resolved === 4 &&
      dry.converted === 2 &&
      dry.failed_resolve === 1 &&
      dry.failed_convert === 1 &&
      dry.skip_sku === 1 &&
      dry.skip_no_url === 1 &&
      dry.skip_taobao === 1 &&
      dry.skipped_already === 1 &&
      dry.cacheHits === 2,
    JSON.stringify(dry)
  );
  check("dry-run 零写库", JSON.stringify(linkRows(db)) === before);
  check("bid 去重缓存：RulMKfe1f 仅解析 1 次", deps.calls.filter((u) => u === POST_A).length === 1);

  // apply：仅插入 provider='jd'、raw_url=weibo.com permalink，中间链不落库
  const applied = await runOnDb(db, true, deps);
  check(
    "apply converted=2",
    applied.converted === 2 && applied.mode === "apply",
    JSON.stringify(applied)
  );
  const rows = linkRows(db);
  check("apply 后 post_links 共 3 行", rows.length === 3, JSON.stringify(rows));
  const inserted = rows.find((r) => r.post_id === 1);
  check(
    "插入行 raw_url=weibo.com permalink、provider='jd'、label='去京东购买'",
    inserted &&
      inserted.raw_url === POST_A &&
      !inserted.raw_url.includes("sclick") &&
      !inserted.raw_url.includes("union-click") &&
      inserted.target_url === PROMO &&
      inserted.provider === "jd" &&
      inserted.label === LABEL_JD,
    JSON.stringify(inserted)
  );

  // 幂等：再 apply 一轮，全部 skipped_already，converted=0，无重复行
  const idem = await runOnDb(db, true, deps);
  check(
    "幂等：第二轮 converted=0、无重复插入",
    idem.converted === 0 && linkRows(db).length === 3,
    JSON.stringify(idem)
  );

  // 事务回滚注入：对 post 8 抛错 → 整体回滚零写入
  insertPost(db, { title: "H-rollback", content: `再发 ${POST_A}` }); // 8
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    const stmt = origPrepare(sql, ...args);
    if (sql === INSERT_LINK) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...a) => {
        if (a[0] === 8) throw new Error("injected rollback");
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
  check(
    "事务回滚注入：apply 抛错冒泡且行数不变",
    threw && linkRows(db).length === 3 && !linkRows(db).some((r) => r.post_id === 8)
  );

  const limited = await runOnDb(db, false, deps, 1);
  check(
    "--limit=1 只扫 1 帖",
    limited.posts === 1 && limited.matched === 1,
    JSON.stringify(limited)
  );

  // 同帖重复 permalink + 同 bid 多 active 落地：按 (post_id, stripTrackingParams(raw_url)) 只插 1 行
  {
    const dupDb = createTestDb();
    const dupPost = insertPost(dupDb, {
      title: "dup-same-post",
      content: `${POST_A}?utm_source=a 再发 ${POST_A} 移动态 https://m.weibo.cn/detail/RulMKfe1f`,
    });
    const otherPost = insertPost(dupDb, { title: "dup-other-post", content: `另一帖 ${POST_A}` });
    const ACTIVE_LANDING_2 = "https://pro.m.jd.com/mall/active/9Z9Y8X/index.html";
    const PROMO_2 = "https://union.click.jd.com/our-promo-2";
    const dupDeps = {
      resolve: async () => ({
        landings: new Map([
          [ACTIVE_LANDING, POST_A],
          [ACTIVE_LANDING_2, POST_A],
        ]),
        stats: {},
      }),
      convert: async (landing) => [
        {
          rawUrl: landing,
          status: "converted",
          targetUrl: landing === ACTIVE_LANDING ? PROMO : PROMO_2,
        },
      ],
    };
    const dupOut = await runOnDb(dupDb, true, dupDeps);
    const dupRows = linkRows(dupDb);
    check(
      "同帖重复 permalink/多 active 落地只插 1 行（保留首个 active 落地结果）",
      dupOut.converted === 2 &&
        dupRows.length === 2 &&
        dupRows.filter((r) => r.post_id === dupPost).length === 1 &&
        dupRows.filter((r) => r.post_id === otherPost).length === 1 &&
        dupRows.every(
          (r) =>
            r.raw_url === POST_A &&
            r.target_url === PROMO &&
            r.provider === "jd" &&
            r.label === LABEL_JD
        ),
      JSON.stringify({ dupOut, dupRows })
    );
    dupDb.close();
  }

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
    console.error(`[weibo-post-backfill] 未知参数：${unknown.join(" ")}（用 --help 查看用法）`);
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
    console.error(`[weibo-post-backfill] 无法打开数据库：${file} :: ${err.message}`);
    process.exit(1);
  }
  db.pragma("busy_timeout = 10000");
  if (!readJdUnionConfig()) {
    console.error(
      "[weibo-post-backfill] 警告：京东联盟未配置（JD_UNION_ENABLED=1 + 必填项），转链将全部 failed"
    );
  }
  try {
    await runOnDb(db, apply, defaultDeps(), limit);
  } finally {
    db.close();
  }
}

await main();
