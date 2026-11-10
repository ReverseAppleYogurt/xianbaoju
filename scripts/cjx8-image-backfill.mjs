/**
 * 回填 cjx8 帖子的详情页图片（openapi 只给正文文本，图要重新抓详情页）。
 *
 *   node --experimental-strip-types scripts/cjx8-image-backfill.mjs --limit 5            # dry-run
 *   node --experimental-strip-types scripts/cjx8-image-backfill.mjs --limit 5 --apply    # 写库
 *
 * 安全与正确性约定：
 * - 只填空值：已有 posts.image 或已有 post_images 的帖子不会被动；
 * - 无图的帖子写一条 status='none' 的占位行，下一轮不再重复抓（否则会反复抓同一批）；
 * - 单帖一个短事务，撞 (post_id,url) 唯一索引静默跳过；SQLITE_BUSY 重试 3 次不计数；
 * - 每帖间隔 2.5–3.7s，单轮默认 20、上限 100；软封/WAF 连续 2 次即停（exit 3）；
 * - 写前把该帖 before 状态追加到 data/backups/cjx8-image-backfill-*.jsonl；
 * - 退出码：0 完成 / 2 无候选 / 3 WAF / 1 部分失败。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import * as cheerio from "cheerio";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const { imageHash } = await import("../src/lib/post-images.ts");
const { itemToRaw } = await import("../src/lib/openapi-parse.ts");
const { assertPublicUrlDeep } = await import("../src/lib/ssrf.ts");

const ROOT = path.resolve(import.meta.dirname, "..");
const DB_PATH = path.resolve(ROOT, process.env.DB_PATH ?? "data/zhxb.db");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SITE = "https://cjx8.com";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--"))
    return process.argv[i + 1];
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}
const has = (name) => process.argv.includes(`--${name}`);
const num = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const APPLY = has("apply") && !has("dry-run");
const LIMIT = Math.min(100, Math.max(1, num(arg("limit", "20"), 20)));
const DELAY = Math.max(2500, num(arg("delay", "2500"), 2500));
const ONE_ID = Number(arg("id", "0")) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowStamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const isBusy = (err) =>
  /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(
    String(err?.code ?? "") + " " + String(err?.message ?? err)
  );
/** 同步重试（事务回调必须同步）；只对锁冲突重试，其他错误照常抛 */
function withBusyRetry(fn, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusy(err) || i === tries - 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    }
  }
}

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 15000");

// 不限定 source_name：cjx8 既有 openapi 源，也有 HTML 列表源（超级线报），
// 两者详情页结构一致，统一按 URL 判定，否则 HTML 源的帖子永远补不到图。
const CAND = `SELECT p.id, p.source_url, p.title, p.image
  FROM posts p
 WHERE p.status='published'
   AND IFNULL(p.image,'')=''
   AND p.source_url LIKE 'https://cjx8.com/post/%'
   AND NOT EXISTS (
     SELECT 1 FROM post_images pi
      WHERE pi.post_id=p.id AND (pi.status='ok' OR pi.source='backfill-none')
   )
   AND NOT EXISTS (
     SELECT 1 FROM post_images pf
      WHERE pf.post_id=p.id AND pf.source='backfill-failed'
        AND pf.created_at > datetime('now','-7 days','localtime')
   )
   ${ONE_ID ? "AND p.id=?" : ""}
 ORDER BY p.id DESC LIMIT ?`;
const rows = ONE_ID ? db.prepare(CAND).all(ONE_ID, LIMIT) : db.prepare(CAND).all(LIMIT);

if (!rows.length) {
  console.log("[backfill] candidates=0 written=0 noImage=0 failed=0");
  db.close();
  // 与脚本头部注释/循环驱动约定一致：2 = 无候选，调用方立即停止
  process.exit(2);
}

async function homeCookie() {
  const res = await fetch(SITE + "/", {
    headers: { "user-agent": UA, accept: "text/html" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}
let cookie = await homeCookie();

async function fetchDetail(url) {
  await assertPublicUrlDeep(url);
  let current = url;
  for (let hop = 0; hop < 3; hop++) {
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        referer: SITE + "/",
        ...(cookie ? { cookie } : {}),
      },
    });
    if (res.status === 403) {
      // Cookie 可能已失效：重取一次再试
      cookie = await homeCookie();
      res.body?.cancel().catch(() => {});
      continue;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { status: res.status, html: "" };
      current = new URL(loc, current).toString();
      await assertPublicUrlDeep(current);
      await res.body?.cancel().catch(() => {});
      continue;
    }
    return { status: res.status, html: await res.text() };
  }
  return { status: 508, html: "" };
}

/**
 * cjx8 详情页正文在 `#post`，评论区在 `#comment`（是 #post 的后代）。
 * 先剔除导航/侧栏/评论，再取 #post，避免评论头像与推荐位混进图集；
 * 取不到就返回空串，绝不退回整页。
 */
function articleHtml(html) {
  try {
    const $ = cheerio.load(html);
    $("script,style,noscript,header,footer,nav,.mega-menu,.sidebar-post").remove();
    $("#comment, #comment-list, .comment-item, .comment-content").remove();
    const node = $("#post").first();
    return node.length ? (node.html() ?? "") : "";
  } catch {
    return "";
  }
}

const backupFile = path.join(ROOT, "data/backups", `cjx8-image-backfill-${Date.now()}.jsonl`);
if (APPLY) fs.mkdirSync(path.dirname(backupFile), { recursive: true });

let written = 0;
let noImage = 0;
let parseFailed = 0;
let failed = 0;
let wafStreak = 0;
let wafStop = false;
const report = [];

const insertImage = db.prepare(
  `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
   VALUES (?, ?, ?, 'backfill', ?, 'ok', ?)`
);
const insertSkip = db.prepare(
  `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
   VALUES (?, '', 0, 'backfill-none', '', 'none', ?)`
);
// 解析失败也占位，但用不同 source 便于事后筛选重跑；否则失败帖 id 最大、
// 每轮都排在最前，会永久占满候选窗口并触发 exit 1 让循环停摆。
const insertSkipFailed = db.prepare(
  `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
   VALUES (?, '', 0, 'backfill-failed', '', 'none', ?)`
);
// 帖子已删（404/410）：永久退出队列，来源单独标记便于审计
const insertSkipGone = db.prepare(
  `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
   VALUES (?, '', 0, 'backfill-gone', '', 'none', ?)`
);

for (const row of rows) {
  await sleep(DELAY + Math.floor(Math.random() * 1200));
  try {
    const { status, html } = await fetchDetail(row.source_url);
    // 404/410 是「帖子已删」，不是封禁：写 gone 占位退出队列，不能每轮反复命中
    if (status === 404 || status === 410) {
      noImage += 1;
      report.push({ id: row.id, status, result: "gone" });
      if (APPLY) withBusyRetry(() => insertSkipGone.run(row.id, nowStamp()));
      continue;
    }
    // 只有明确的限流/挑战页才算 WAF。短页面可能是正常无图帖或页面结构变化，
    // 之前把 <2000 字当 WAF 会让同一批短页帖每轮占满候选窗口、静默空转。
    const softWaf =
      status === 403 ||
      status === 429 ||
      status === 503 ||
      /安全校验|人机校验|Just a moment|cf-challenge/i.test(html.slice(0, 5000));
    if (softWaf) {
      failed += 1;
      wafStreak += 1;
      report.push({ id: row.id, status, result: "waf" });
      if (wafStreak >= 2) {
        wafStop = true;
        console.warn("[backfill] 连续软封/WAF，停止本轮");
        break;
      }
      continue;
    }
    wafStreak = 0;
    if (status >= 400) {
      failed += 1;
      report.push({ id: row.id, status, result: "http-error" });
      continue;
    }

    const body = articleHtml(html);
    const srcId = (/\/post\/(\d+)/.exec(row.source_url) ?? [])[1] ?? "";
    const parsed = body ? itemToRaw({ id: srcId, title: row.title, content: body }, SITE) : null;

    // 解析失败不能当成「真无图」：占位行会让该帖永久退出候选队列，再也补不回来
    if (status !== 200 || !body || !parsed) {
      parseFailed += 1;
      report.push({ id: row.id, status, result: "parse-failed" });
      // 单独计数：这是页面结构问题，不该当成瞬时故障触发 exit 1 / 循环退避
      if (APPLY) withBusyRetry(() => insertSkipFailed.run(row.id, nowStamp()));
      continue;
    }

    const urls = (parsed.images ?? []).slice(0, 9);
    if (!urls.length) {
      noImage += 1;
      report.push({ id: row.id, status, result: "no-image" });
      if (APPLY) withBusyRetry(() => insertSkip.run(row.id, nowStamp()));
      continue;
    }

    if (APPLY) {
      fs.appendFileSync(
        backupFile,
        JSON.stringify({ id: row.id, at: nowStamp(), before: row.image, urls }) + "\n",
        "utf8"
      );
      const wrote = withBusyRetry(() =>
        db.transaction(() => {
          const changed = db
            .prepare("UPDATE posts SET image=? WHERE id=? AND IFNULL(image,'')=''")
            .run(urls[0], row.id).changes;
          if (!changed) return 0;
          urls.forEach((u, i) => insertImage.run(row.id, u, i, imageHash(u), nowStamp()));
          return 1;
        })()
      );
      if (wrote) written += 1;
      report.push({ id: row.id, status, result: wrote ? "written" : "skipped", urls });
    } else {
      report.push({ id: row.id, status, result: "dry", urls });
    }
  } catch (err) {
    failed += 1;
    report.push({ id: row.id, result: "error", reason: String(err?.message ?? err) });
  }
}

db.close();
const outPath = path.join(ROOT, "artifacts", `cjx8-image-backfill-${Date.now()}.json`);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      apply: APPLY,
      candidates: rows.length,
      written,
      noImage,
      parseFailed,
      failed,
      wafStop,
      report,
    },
    null,
    2
  ),
  "utf8"
);
console.log(
  `[backfill] candidates=${rows.length} written=${written} noImage=${noImage} parseFailed=${parseFailed} failed=${failed} apply=${APPLY}`
);
console.log(`[backfill] 证据：${outPath}`);
if (wafStop) process.exitCode = 3;
else if (failed > 0) process.exitCode = 1;
// 整轮一条都没写、却有解析失败：通常是站点改版，必须让 cron 侧看到红灯
else if (parseFailed > 0 && written === 0) process.exitCode = 1;
