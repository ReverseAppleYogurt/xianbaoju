/**
 * 采集 cjx8 详情页的评论区并写入 comments 表（source='cjx8'）。
 *
 * 这是「学习交流」用途的人工/小批量导入器，不是常驻采集源：
 *   node --experimental-strip-types scripts/cjx8-comments.mjs --id 35432 --apply
 *   node --experimental-strip-types scripts/cjx8-comments.mjs --limit 5 --apply --pending
 *
 * 约定：
 * - 默认 dry-run，只有 --apply 才写库；
 * - 单帖间隔默认 4s（最小 1.5s），单轮默认 5 帖、上限 30 帖，避免触发 WAF；
 * - 写库前把该帖现有评论备份到 data/backups/；
 * - 去重靠 comments 的部分唯一索引 (post_id, source, source_id)；
 * - source_id 是「作者+时间+内容」的指纹，重复抓同一页不会重复入库。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const { parseComments, looksWaf } = await import("../src/lib/cjx8-comments.ts");
const { assertPublicUrlDeep } = await import("../src/lib/ssrf.ts");

const ROOT = path.resolve(import.meta.dirname, "..");
const DB_PATH = path.resolve(ROOT, process.env.DB_PATH ?? "data/zhxb.db");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SOURCE = "cjx8";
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

const APPLY = has("apply");
// 默认先审后发：入库 pending，后台批量通过后才上站；--publish 才直接发布
const PENDING = !has("publish");
const DELAY = Math.max(1500, num(arg("delay", "4000"), 4000));
const LIMIT = Math.min(30, Math.max(1, num(arg("limit", "5"), 5)));
const ONE_ID = Number(arg("id", "0")) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(DB_PATH)) {
  console.error(`[comments] 找不到 ${DB_PATH}`);
  process.exit(1);
}

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 5000");

let rows;
if (ONE_ID) {
  rows = db
    .prepare(
      "SELECT id, source_url, published_at FROM posts WHERE id=? AND source_url LIKE 'https://cjx8.com/post/%'"
    )
    .all(ONE_ID);
} else {
  rows = db
    .prepare(
      `SELECT id, source_url, published_at FROM posts
        WHERE source_name='cjx8-openapi' AND status='published'
          AND source_url LIKE 'https://cjx8.com/post/%'
        ORDER BY id DESC LIMIT ?`
    )
    .all(LIMIT);
}

async function fetchText(url, cookie) {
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

// 详情页无 Referer 会被 302 到 /waf；先取首页 Cookie 再带 Referer 访问
const home = await fetch(SITE + "/", {
  headers: { "user-agent": UA, accept: "text/html" },
  redirect: "manual",
});
const cookie = (home.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

const insert = db.prepare(
  `INSERT INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT DO NOTHING`
);

let inserted = 0;
let skipped = 0;
let failed = 0;
const report = [];

for (const row of rows) {
  await sleep(DELAY);
  const url = row.source_url;
  try {
    const { status, html } = await fetchText(url, cookie);
    if (looksWaf(html, status) || status >= 400) {
      failed += 1;
      report.push({ postId: row.id, url, status, result: status >= 400 ? "http-error" : "waf" });
      console.warn(`[comments] 请求失败 ${url} status=${status}，本轮停止`);
      break;
    }
    const comments = parseComments(html, { postPublishedAt: row.published_at });
    if (!comments.length) {
      report.push({ postId: row.id, url, status, result: "empty" });
      continue;
    }
    if (APPLY) {
      const dir = path.join(ROOT, "data/backups");
      fs.mkdirSync(dir, { recursive: true });
      const dump = db.prepare("SELECT * FROM comments WHERE post_id=?").all(row.id);
      fs.writeFileSync(
        path.join(dir, `cmt-${row.id}-${Date.now()}.json`),
        JSON.stringify(dump, null, 2),
        "utf8"
      );
      const statusValue = PENDING ? "pending" : "published";
      let localInserted = 0;
      db.transaction(() => {
        for (const c of comments) {
          const r = insert.run(
            row.id,
            c.author,
            c.content,
            statusValue,
            c.createdAt,
            SOURCE,
            c.sourceId,
            c.quote
          );
          if (r.changes === 1) localInserted += 1;
        }
      })();
      inserted += localInserted;
      skipped += comments.length - localInserted;
      report.push({
        postId: row.id,
        url,
        status,
        parsed: comments.length,
        inserted: localInserted,
      });
    } else {
      report.push({ postId: row.id, url, status, parsed: comments.length, sample: comments[0] });
    }
  } catch (err) {
    failed += 1;
    report.push({ postId: row.id, url, result: "error", reason: String(err?.message ?? err) });
  }
}

db.close();
const outPath = path.join(ROOT, "artifacts", `cjx8-comments-${Date.now()}.json`);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(
  outPath,
  JSON.stringify({ apply: APPLY, pending: PENDING, inserted, skipped, failed, report }, null, 2),
  "utf8"
);
console.log(
  `[comments] posts=${rows.length} inserted=${inserted} skipped=${skipped} failed=${failed} apply=${APPLY}`
);
console.log(`[comments] 证据：${outPath}`);
if (failed > 0) process.exitCode = 1;
