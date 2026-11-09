/**
 * 回填 cjx8 帖子的详情页图片（openapi 只给正文文本，图要重新抓详情页）。
 *
 *   node --experimental-strip-types scripts/cjx8-image-backfill.mjs --limit 5            # dry-run
 *   node --experimental-strip-types scripts/cjx8-image-backfill.mjs --limit 5 --apply    # 写库
 *
 * 安全约定：
 * - 只填空值：已有 posts.image 或已有 post_images 的帖子不会被动；
 * - 单帖一个短事务，撞 (post_id,url) 唯一索引静默跳过；
 * - 每帖间隔 2.5–3.7s，单轮默认 20、上限 100；WAF 连续出现立即停止；
 * - 写前把该帖 before 状态追加到 data/backups/cjx8-image-backfill-*.jsonl。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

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
const DELAY = Math.max(1200, num(arg("delay", "2500"), 2500));
const ONE_ID = Number(arg("id", "0")) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowStamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 5000");

const CAND = `SELECT p.id, p.source_url, p.title, p.image
  FROM posts p
 WHERE p.source_name='cjx8-openapi' AND p.status='published'
   AND IFNULL(p.image,'')=''
   AND p.source_url LIKE 'https://cjx8.com/post/%'
   AND NOT EXISTS (SELECT 1 FROM post_images pi WHERE pi.post_id=p.id)
   ${ONE_ID ? "AND p.id=?" : ""}
 ORDER BY p.id DESC LIMIT ?`;
const rows = ONE_ID ? db.prepare(CAND).all(ONE_ID, LIMIT) : db.prepare(CAND).all(LIMIT);

if (!rows.length) {
  console.log("[backfill] 没有候选");
  db.close();
  process.exit(0);
}

const home = await fetch(SITE + "/", { headers: { "user-agent": UA, accept: "text/html" } });
const cookie = (home.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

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
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { status: res.status, html: "" };
      current = new URL(loc, current).toString();
      await assertPublicUrlDeep(current);
      continue;
    }
    return { status: res.status, html: await res.text() };
  }
  return { status: 508, html: "" };
}

const backupFile = path.join(ROOT, "data/backups", `cjx8-image-backfill-${Date.now()}.jsonl`);
if (APPLY) fs.mkdirSync(path.dirname(backupFile), { recursive: true });

let written = 0;
let noImage = 0;
let failed = 0;
let wafStreak = 0;
const report = [];

for (const row of rows) {
  await sleep(DELAY + Math.floor(Math.random() * 1200));
  try {
    const { status, html } = await fetchDetail(row.source_url);
    const waf = /安全校验|人机校验|Just a moment|cf-challenge/i.test(html.slice(0, 5000));
    if (status === 403 || status === 429 || waf) {
      failed += 1;
      wafStreak += 1;
      report.push({ id: row.id, status, result: "waf" });
      if (wafStreak >= 2) {
        console.warn("[backfill] 连续 WAF，停止本轮");
        break;
      }
      continue;
    }
    wafStreak = 0;
    // 只取正文容器，避免把评论/头像算进来；itemToRaw 会先把 /douban-proxy?url= 还原成原始图
    const m =
      /<div[^>]*class=["'][^"']*article-content[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i.exec(
        html
      );
    const body = m ? m[1] : html;
    const srcId = (/\/post\/(\d+)/.exec(row.source_url) ?? [])[1] ?? "";
    const parsed = itemToRaw({ id: srcId, title: row.title, content: body }, SITE);
    const urls = (parsed?.images ?? []).slice(0, 9);
    if (!urls.length) {
      noImage += 1;
      report.push({ id: row.id, status, result: "no-image" });
      continue;
    }
    const line = JSON.stringify({ id: row.id, at: nowStamp(), before: row.image, urls });
    if (APPLY) fs.appendFileSync(backupFile, line + "\n", "utf8");
    if (!APPLY) {
      report.push({ id: row.id, status, result: "dry", urls });
      continue;
    }
    const ins = db.prepare(
      `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
       VALUES (?, ?, ?, 'backfill', ?, 'ok', ?)`
    );
    const wrote = db.transaction(() => {
      const changed = db
        .prepare("UPDATE posts SET image=? WHERE id=? AND IFNULL(image,'')=''")
        .run(urls[0], row.id).changes;
      if (!changed) return 0;
      urls.forEach((u, i) => ins.run(row.id, u, i, imageHash(u), nowStamp()));
      return 1;
    })();
    if (wrote) written += 1;
    report.push({ id: row.id, status, result: wrote ? "written" : "skipped", urls });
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
    { apply: APPLY, candidates: rows.length, written, noImage, failed, report },
    null,
    2
  ),
  "utf8"
);
console.log(
  `[backfill] candidates=${rows.length} written=${written} noImage=${noImage} failed=${failed} apply=${APPLY}`
);
console.log(`[backfill] 证据：${outPath}`);
// 有失败就让调用方（cron/人工）能感知，而不是永远 exit 0
if (failed > 0) process.exitCode = 1;
