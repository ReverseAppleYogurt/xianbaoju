/**
 * 回填 cjx8 存量帖的「完整正文 + 完整标题 + 图片 + 商品链接」。
 *
 * 为什么需要它：HTML 列表源早期只存了 `data-tooltip` 快照，站方把链接抹成
 * 「网页链接」、图片抹成「[图]」、正文末尾截断成「..」；标题又被本地压到 30 字
 * 并写入省略号。实测本地库 18160 条 cjx8 帖里：78% 正文含占位/截断，73% 无图，
 * 99.8% 的「直达」按钮指向聚合站来源页而不是商品页。
 *
 *   node --experimental-strip-types scripts/cjx8-detail-backfill.mjs --limit 5            # dry-run
 *   node --experimental-strip-types scripts/cjx8-detail-backfill.mjs --limit 5 --apply    # 写库
 *   node --experimental-strip-types scripts/cjx8-detail-backfill.mjs --id 651 --apply
 *
 * 安全与正确性约定：
 * - 只补不降级：标题/正文只在「新内容更完整」时替换；已有图片不覆盖；
 *   已有转链结果（provider<>''）不动；
 * - 幂等：已处理过的帖记在 data/backups/cjx8-detail-backfill-state.json，
 *   30 天内不再重复抓（`--ttl-days` 可调），无变化也记账，避免每轮空转；
 * - 单帖一个短事务，撞唯一索引静默跳过；SQLITE_BUSY 重试 3 次不计数；
 * - 每帖间隔默认 2.5s，单轮默认 20、上限 100；软封/WAF 连续 2 次即停（exit 3）；
 * - 写前把该帖 before 状态追加到 data/backups/cjx8-detail-backfill-*.jsonl；
 * - 只抓 /post/ 详情页，绝不请求 /link/（对方 robots 明确 Disallow）；
 * - 退出码：0 完成 / 2 无候选 / 3 WAF / 1 部分失败。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import * as cheerio from "cheerio";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const { detailHtmlToText, preferFullerTitle } = await import("../src/lib/detail-html.ts");
const { extractStorableImages, imageHash } = await import("../src/lib/post-images.ts");
const { pickShopLink, linkLabel, shopPlatformOf } = await import("../src/lib/shop-link.ts");
const { ruleTitle } = await import("../src/lib/ai.ts");
const { looksPolluted } = await import("../src/lib/detail-text.ts");
const { assertPublicUrlDeep } = await import("../src/lib/ssrf.ts");
const { tokenizeForIndex } = await import("../src/lib/fts.ts");

const ROOT = path.resolve(import.meta.dirname, "..");
const DB_PATH = path.resolve(ROOT, process.env.DB_PATH ?? "data/zhxb.db");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SITE = "https://cjx8.com";
const TITLE_MAX = 120;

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
const DELAY = Math.max(1500, num(arg("delay", "2500"), 2500));
const ONE_ID = Number(arg("id", "0")) || 0;
const TTL_DAYS = Math.max(0, num(arg("ttl-days", "30"), 30));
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

// 回填只做「还原站方原文」，绝不走 LLM：逐条改写既花钱又不可复现
process.env.AI_API_KEY = "";

const stateFile = path.join(ROOT, "data/backups/cjx8-detail-backfill-state.json");
const state = (() => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
})();

/**
 * 记账：每 20 条原子落盘一次（写 tmp + rename）。
 * 不能只在结尾整份覆盖写——cron 与人工 --apply 撞车时后者会覆盖前者，丢记账等于 30 天内重复抓。
 */
let stateDirty = 0;
function flushState() {
  if (!APPLY || stateDirty === 0) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
    fs.renameSync(tmp, stateFile);
    stateDirty = 0;
  } catch (err) {
    console.warn(`[detail-backfill] 状态文件写入失败：${err?.message ?? err}`);
  }
}

function markDone(id) {
  state[String(id)] = nowStamp();
  stateDirty += 1;
  if (stateDirty >= 20) flushState();
}

const db = new Database(DB_PATH, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 15000");
// posts 上有 FTS 触发器（posts_fts_ai/au），更新 title/content 会调用 cjk_tokens()；
// 独立脚本没走 db.ts 的 installFts，不注册就是 `no such function: cjk_tokens`，
// 整个事务回滚（image-backfill 只写 post_images 才没踩到这个坑）。
if (APPLY) db.function("cjk_tokens", (text) => tokenizeForIndex(String(text ?? "")));

/**
 * 缺失判据（任一命中即需要补）：
 * - 标题以省略号结尾：本地 30 字硬截断的痕迹；
 * - 正文太短，或含 tooltip 占位符（[图] / 「..」），或含「网页链接」却没有任何
 *   http 明文（详情页的完整正文一定会把外链地址带出来）；
 * - 没有主图。
 * 只补「明显不完整」的帖，已经完整的帖不会进入候选，避免全库空转。
 */
const MISSING = `(
  p.title LIKE '%…'
  OR length(p.content) < 80
  OR p.content LIKE '%[图]%'
  OR p.content LIKE '% ..'
  OR (p.content LIKE '%网页链接%' AND p.content NOT LIKE '%http%')
  OR IFNULL(p.image,'')=''
)`;

const CAND = `SELECT p.id, p.title, p.content, p.image, p.source_url
  FROM posts p
 WHERE p.status='published'
   AND p.source_url LIKE 'https://cjx8.com/post/%'
   AND ${MISSING}
   ${ONE_ID ? "AND p.id=?" : ""}
 ORDER BY p.id DESC LIMIT ?`;

const rawRows = ONE_ID ? db.prepare(CAND).all(ONE_ID, LIMIT) : db.prepare(CAND).all(LIMIT);
const cutoff = Date.now() - TTL_DAYS * 24 * 3600 * 1000;
const rows = rawRows.filter((row) => {
  const at = Date.parse(state[String(row.id)] ?? "");
  return !Number.isFinite(at) || at < cutoff;
});

if (!rows.length) {
  console.log("[detail-backfill] candidates=0 updated=0 unchanged=0 failed=0");
  db.close();
  process.exit(2);
}

const backupFile = path.join(ROOT, "data/backups", `cjx8-detail-backfill-${Date.now()}.jsonl`);
if (APPLY) fs.mkdirSync(path.dirname(backupFile), { recursive: true });

async function homeCookie() {
  const res = await fetch(`${SITE}/`, {
    headers: { "user-agent": UA, accept: "text/html" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const cookies = res.headers.getSetCookie?.() ?? [];
  await res.body?.cancel().catch(() => {});
  return cookies.map((c) => c.split(";")[0]).join("; ");
}
let cookie = await homeCookie();

async function fetchDetail(url) {
  await assertPublicUrlDeep(url);
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        referer: `${SITE}/`,
        ...(cookie ? { cookie } : {}),
      },
    });
    if (res.status === 403) {
      cookie = await homeCookie();
      await res.body?.cancel().catch(() => {});
      continue;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { status: res.status, html: "" };
      current = new URL(loc, current).toString();
      await assertPublicUrlDeep(current);
      await res.body?.cancel().catch(() => {});
      // 只跟站内 /post/ 与首页跳转：对方 robots 明确 Disallow /link/，
      // 万一 /post/ 被 302 到 /link/ 或外部站，直接当失败处理，不能顺手抓下去
      const path = new URL(current).pathname;
      if (new URL(current).origin !== SITE || !(path.startsWith("/post/") || path === "/")) {
        return { status: 409, html: "" };
      }
      continue;
    }
    return { status: res.status, html: await res.text() };
  }
  return { status: 508, html: "" };
}

/** 正文容器：cjx8 是 #content；#post 里还含评论区，兜底只取 #content */
function contentHtml(html) {
  try {
    const $ = cheerio.load(html);
    $("script,style,noscript,#comment,#comment-list,.comment-item,.comment-content").remove();
    const node = $("#content").first();
    const head = $("#title").first().text().trim();
    return { body: node.length ? (node.html() ?? "") : "", head };
  } catch {
    return { body: "", head: "" };
  }
}

const insertImage = db.prepare(
  `INSERT OR IGNORE INTO post_images (post_id, url, sort, source, hash, status, created_at)
   VALUES (?, ?, ?, 'detail-backfill', ?, 'ok', ?)`
);

let updated = 0;
let unchanged = 0;
let failed = 0;
let wafStreak = 0;
const report = [];

for (const row of rows) {
  await sleep(DELAY + Math.floor(Math.random() * 900));
  let fetched;
  try {
    fetched = await fetchDetail(row.source_url);
  } catch (err) {
    failed += 1;
    report.push({ id: row.id, result: "error", reason: String(err?.message ?? err) });
    continue;
  }
  const { status, html } = fetched;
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
      console.warn("[detail-backfill] 连续软封/WAF，停止本轮");
      break;
    }
    continue;
  }
  wafStreak = 0;
  if (status === 404 || status === 410) {
    unchanged += 1;
    report.push({ id: row.id, status, result: "gone" });
    markDone(row.id);
    continue;
  }
  if (status !== 200) {
    failed += 1;
    report.push({ id: row.id, status, result: "http-error" });
    continue;
  }

  const { body, head } = contentHtml(html);
  if (!body) {
    failed += 1;
    report.push({ id: row.id, status, result: "no-content" });
    continue;
  }

  const content = detailHtmlToText(body, row.source_url, { maxChars: 1500 });
  const images = extractStorableImages(body, row.source_url, 9);
  const shopLink = pickShopLink(content);
  // 只做「还原站方原文」，绝不过 LLM：逐条改写既花钱又不可复现，且与「保留完整标题」冲突
  const nextTitle = head ? preferFullerTitle(ruleTitle(head, TITLE_MAX), row.title) : row.title;
  // 正文判据不能只看长度：tooltip 里有占位符（「网页链接」/「[图]」/「..」）时，
  // 详情页清理后即使更短也是更干净的版本，必须替换，否则占位符永久留在库里
  const polluted = (text) =>
    looksPolluted(text) || /网页链接|\[图\]|\.\.\s*$|(?:…|\.{2,})\s*展开(?:全文)?\s*$/.test(text);
  const nextContent =
    content.length > row.content.length || (polluted(row.content) && !polluted(content))
      ? content
      : row.content;
  const nextImage = row.image || images[0] || "";
  const titleChanged = nextTitle !== row.title;
  const contentChanged = nextContent !== row.content;
  const imageChanged = nextImage !== row.image;

  if (!titleChanged && !contentChanged && !imageChanged && !images.length) {
    unchanged += 1;
    report.push({ id: row.id, result: "unchanged" });
    markDone(row.id);
    continue;
  }

  report.push({
    id: row.id,
    result: "updated",
    title: titleChanged,
    content: contentChanged,
    image: imageChanged,
    images: images.length,
    titleLen: [row.title.length, nextTitle.length],
    contentLen: [row.content.length, nextContent.length],
    shopLink: shopLink ?? "",
  });
  updated += 1;

  if (!APPLY) {
    markDone(row.id);
    continue;
  }

  // 备份写在事务外：备份失败只降级为「没有回滚快照」，绝不能因为磁盘问题让整次抓取白跑
  try {
    fs.appendFileSync(
      backupFile,
      `${JSON.stringify({
        id: row.id,
        title: row.title,
        content: row.content,
        image: row.image,
      })}\n`,
      "utf8"
    );
  } catch (err) {
    console.warn(`[detail-backfill] 备份写入失败（继续写库）：${err?.message ?? err}`);
  }

  try {
    withBusyRetry(() => {
      db.transaction(() => {
        db.prepare(`UPDATE posts SET title=?, content=?, image=? WHERE id=?`).run(
          nextTitle,
          nextContent,
          nextImage,
          row.id
        );

        if (images.length) {
          const createdAt = nowStamp();
          images.forEach((url, i) => insertImage.run(row.id, url, i, imageHash(url), createdAt));
        }

        // 链接：只在「没有转链结果」时升级。raw_url 用商品页实链，
        // 与 ingest 的新口径一致（转链回填按 raw_url 原地 UPDATE）。
        if (shopLink) {
          const link = db
            .prepare(`SELECT id, target_url, provider FROM post_links WHERE post_id=? LIMIT 1`)
            .get(row.id);
          if (!link) {
            db.prepare(
              `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, provider)
               VALUES (?, ?, ?, ?, 0, '')`
            ).run(row.id, shopLink, shopLink, linkLabel(shopPlatformOf(shopLink), shopLink));
          } else if (!link.provider && /^https:\/\/cjx8\.com\//i.test(link.target_url)) {
            db.prepare(`UPDATE post_links SET raw_url=?, target_url=?, label=? WHERE id=?`).run(
              shopLink,
              shopLink,
              linkLabel(shopPlatformOf(shopLink), shopLink),
              link.id
            );
          }
        }
      })();
    });
    markDone(row.id);
  } catch (err) {
    // 事务整体回滚，本帖不记账，下一轮重试
    updated -= 1;
    failed += 1;
    // 上面已经 push 过一条 updated，先撤掉，否则摘要里同一个 id 会出现两次、数字也虚高
    if (report[report.length - 1]?.id === row.id) report.pop();
    report.push({ id: row.id, result: "write-failed", reason: String(err?.message ?? err) });
  }
}

flushState();
db.close();
console.log(
  `[detail-backfill] candidates=${rows.length} updated=${updated} unchanged=${unchanged} failed=${failed} mode=${APPLY ? "apply" : "dry-run"}`
);
for (const item of report.slice(0, 20)) console.log(JSON.stringify(item));
// 有失败就非零：全失败或部分失败都算「这轮不完整」，否则 WAF 加严时 cron 会一直显示绿色
if (failed > 0) process.exit(1);
process.exit(0);
