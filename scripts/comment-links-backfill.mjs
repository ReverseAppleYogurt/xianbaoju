/**
 * 存量评论链接回补（默认 dry-run，只读库）。
 *
 * 背景：旧版评论解析/落库把 URL 替换成 `[链接]` 后不保留原 URL，存量上游评论
 * 没有可转链的输入。本脚本对已有 `[链接]` 占位但还没有 comment_links 行的评论
 * 重新回访来源页（ixbk 详情页 / cjx8 帖子页），按稳定的 source_id 指纹匹配回原评论，
 * 写入 comment_links 槽位并调用联盟转链（与入库同口径：未配置平台零请求）。
 *
 * 用法：
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/comment-links-backfill.mjs --source ixbk --limit 50
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/comment-links-backfill.mjs --source cjx8 --limit 10 --allow-cjx8-fetch
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/comment-links-backfill.mjs --source all --limit 50 --apply
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/comment-links-backfill.mjs --ids 123,456 --apply
 *
 * 参数：
 *   --source ixbk|cjx8|all   选择来源（默认 all）
 *   --limit N                每来源最多处理多少篇帖子（默认 50）
 *   --ids 123,456            只处理指定帖子 id（正整数，逗号/空白分隔，最多 500）
 *   --delay MS               两篇帖子之间的间隔毫秒（默认 500，cjx8 有 WAF 勿调太快）
 *   --force                  连已有 comment_links 行的评论也重新回访/覆盖转链结果
 *   --allow-cjx8-fetch       显式放开 cjx8 详情页熔断（一次性回补；不传则尊重 CJX8_DETAIL_FETCH_DISABLED=1）
 *   --apply                  写库（不传为 dry-run：只回访+预览转链，不写任何数据）
 *
 * 独立脚本：直接开 better-sqlite3（与 affiliate-backfill.mjs 一致），只写 comment_links，
 * 不写 post_links / posts / comments，不影响帖子主 CTA 与 posts.monetizable。
 */
import path from "node:path";

import Database from "better-sqlite3";

import { convertAffiliateLinks } from "../src/lib/affiliate.ts";
import { isAllowedUrl } from "../src/lib/allowlist.ts";
import { fetchCjx8Comments } from "../src/lib/cjx8-comment-fetch.ts";
import { MAX_COMMENT_LINKS, trimCommentUrl } from "../src/lib/comment-links.ts";
import { embeddedTargetOf } from "../src/lib/inbound-links.ts";
import { parseIxbkComments } from "../src/lib/ixbk-comments.ts";
import { stripTrackingParams } from "../src/lib/jd-union.ts";
import { resolveShortLink } from "../src/lib/shortlink.ts";
import { assertPublicUrlDeep } from "../src/lib/ssrf.ts";

/** 与 comment-link-store.ts 同口径：单帖 3s 预算 + 禁用微博正文 permalink 解析的空桩 */
export const COMMENT_AFFILIATE_BUDGET_MS = 3_000;
export const COMMENT_DISABLED_WEIBO_POST = {
  fetchText: async () => ({ status: 0, text: "" }),
  fetchNoRedirect: async () => ({ status: 0 }),
  resolve: async () => null,
};

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const valueOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};

const MAX_TARGET_IDS = 500;
const parseTargetIds = () => {
  const rawValues = [];
  let found = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ids") {
      found = true;
      let j = i + 1;
      while (j < argv.length && !argv[j].startsWith("--")) {
        rawValues.push(argv[j]);
        j++;
      }
      i = j - 1;
    } else if (arg.startsWith("--ids=")) {
      found = true;
      rawValues.push(arg.slice("--ids=".length));
    }
  }
  if (!found) return null;
  const tokens = rawValues
    .join(",")
    .split(/[,\s]+/)
    .filter(Boolean);
  if (!tokens.length) {
    console.error(
      "--ids 参数非法：不能为空。用法：--ids 123,456（正整数，逗号/空白分隔，最多 500 个）"
    );
    process.exit(2);
  }
  const ids = [];
  const seen = new Set();
  for (const token of tokens) {
    if (!/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token))) {
      console.error(`--ids 参数非法：${JSON.stringify(token)} 不是正整数。`);
      process.exit(2);
    }
    const id = Number(token);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length > MAX_TARGET_IDS) {
    console.error(`--ids 数量过多：${ids.length} 个，最多 ${MAX_TARGET_IDS} 个。`);
    process.exit(2);
  }
  return ids;
};
const TARGET_IDS = parseTargetIds();

const APPLY = has("--apply");
const FORCE = has("--force");
const ALLOW_CJX8_FETCH = has("--allow-cjx8-fetch");
const SOURCE_ARG = String(valueOf("--source", "all")).toLowerCase();
if (!["all", "ixbk", "cjx8"].includes(SOURCE_ARG)) {
  console.error("--source 只能是 ixbk / cjx8 / all");
  process.exit(2);
}
const LIMIT = Math.max(
  1,
  Number(valueOf("--limit", TARGET_IDS ? String(TARGET_IDS.length) : "50")) || 50
);
const DELAY = Math.max(0, Number(valueOf("--delay", "500")) || 0);
const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");

if (ALLOW_CJX8_FETCH) {
  // 显式一次性放开：只在本进程删除熔断变量，不改 .env.local、不影响常驻 web 进程。
  delete process.env.CJX8_DETAIL_FETCH_DISABLED;
}

const db = new Database(DB_PATH, { readonly: !APPLY });
db.pragma("busy_timeout = 5000");

const hasCommentLinksTable = Boolean(
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comment_links'").get()
);
if (!hasCommentLinksTable) {
  console.error(
    "库里还没有 comment_links 表：请先启动一次应用（migrations v45 / schema 会建表）再跑本脚本。"
  );
  db.close();
  process.exit(2);
}

const SOURCES = {
  ixbk: {
    label: "ixbk",
    pattern: "https://news.ixbk.net/%",
  },
  cjx8: {
    label: "cjx8",
    pattern: "%cjx8.com/post/%",
  },
};
const selected = SOURCE_ARG === "all" ? ["ixbk", "cjx8"] : [SOURCE_ARG];

const IDS_SQL = TARGET_IDS ? `AND p.id IN (${TARGET_IDS.map(() => "?").join(", ")})` : "";
const CANDIDATE_SQL = `
  SELECT p.id, p.source_url, p.published_at
    FROM posts p
   WHERE p.status = 'published'
     AND p.source_url LIKE ?
     AND EXISTS (
       SELECT 1 FROM comments c
        WHERE c.post_id = p.id AND c.source = ?
          AND c.content LIKE '%[链接]%'
          AND (? = 1 OR NOT EXISTS (SELECT 1 FROM comment_links cl WHERE cl.comment_id = c.id))
     )
     ${IDS_SQL}
   ORDER BY p.id DESC
   LIMIT ?
`;

const insertLinkStmt = db.prepare(
  `INSERT OR IGNORE INTO comment_links (comment_id, post_id, slot, raw_url, target_url, provider, label)
   VALUES (?, ?, ?, ?, '', '', '')`
);
const updateLinkStmt = db.prepare(
  `UPDATE comment_links SET target_url = ?, provider = ?, label = ? WHERE comment_id = ? AND slot = ?`
);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
const IXBK_HOST = "news.ixbk.net";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** ixbk 详情页抓取：仅 https://news.ixbk.net，逐跳 SSRF 校验，只允许同域重定向 */
async function fetchIxbkHtml(rawUrl) {
  let current = String(rawUrl ?? "").trim();
  let parsed;
  try {
    parsed = new URL(current);
  } catch {
    throw new Error("来源地址不合法");
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== IXBK_HOST) {
    throw new Error("只认 https://news.ixbk.net 详情页");
  }
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicUrlDeep(current, undefined, { rejectNonDefaultPort: true });
    const res = await fetch(current, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`);
      const next = new URL(location, current);
      if (next.protocol !== "https:" || next.hostname.toLowerCase() !== IXBK_HOST) {
        throw new Error("拒绝跳转到非 news.ixbk.net 域名");
      }
      current = next.toString();
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.text()).slice(0, 2 * 1024 * 1024);
  }
  throw new Error("重定向超过 3 跳");
}

/** 与 comment-link-store.ts 同口径：落地页两侧统一协议/80 端口/host 大小写，保留查询参数 */
function normalizeLandingKey(raw) {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned) return "";
  let normalized = cleaned;
  try {
    const url = new URL(cleaned);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.protocol = "https:";
      if (url.port === "80") url.port = "";
      url.hostname = url.hostname.toLowerCase();
      normalized = url.toString();
    }
  } catch {
    /* 非 URL 输入沿用通用归一 */
  }
  return stripTrackingParams(normalized) || normalized;
}

const stats = {
  postsScanned: 0,
  pagesFetched: 0,
  fetchFailed: 0,
  commentsMatched: 0,
  commentsUnmatched: 0,
  linksFound: 0,
  converted: 0,
  written: 0,
  writeFailed: 0,
};

for (const sourceKey of selected) {
  const source = SOURCES[sourceKey];
  const params = [source.pattern, sourceKey, FORCE ? 1 : 0];
  if (TARGET_IDS) params.push(...TARGET_IDS);
  params.push(LIMIT);
  const posts = db.prepare(CANDIDATE_SQL).all(...params);
  console.log(
    `[${source.label}] 候选帖=${posts.length}（模式=${APPLY ? "APPLY" : "dry-run"}${FORCE ? "+force" : ""} 库=${DB_PATH}）`
  );

  for (const post of posts) {
    stats.postsScanned += 1;
    let parsedComments;
    try {
      if (sourceKey === "ixbk") {
        const html = await fetchIxbkHtml(post.source_url);
        parsedComments = parseIxbkComments(html);
      } else {
        parsedComments = await fetchCjx8Comments(post.source_url, post.published_at || undefined);
      }
      stats.pagesFetched += 1;
    } catch (err) {
      stats.fetchFailed += 1;
      console.warn(
        `#${post.id} [${source.label}] 抓取失败：${err instanceof Error ? err.message : String(err)}`
      );
      if (DELAY) await new Promise((r) => setTimeout(r, DELAY));
      continue;
    }

    const existingRows = db
      .prepare("SELECT id, source_id FROM comments WHERE post_id = ? AND source = ?")
      .all(post.id, sourceKey);
    const idBySourceId = new Map(existingRows.map((r) => [String(r.source_id), Number(r.id)]));
    const processedIds = new Set(
      db
        .prepare("SELECT DISTINCT comment_id FROM comment_links WHERE post_id = ?")
        .all(post.id)
        .map((r) => Number(r.comment_id))
    );

    const targets = [];
    for (const parsed of parsedComments) {
      const links = Array.isArray(parsed.links) ? parsed.links : [];
      if (!links.length) continue;
      const commentId = idBySourceId.get(String(parsed.sourceId));
      if (!commentId) {
        stats.commentsUnmatched += 1;
        continue;
      }
      if (!FORCE && processedIds.has(commentId)) continue;
      stats.commentsMatched += 1;
      targets.push({ commentId, links: links.slice(0, MAX_COMMENT_LINKS) });
    }
    if (!targets.length) {
      console.log(`#${post.id} [${source.label}] 无可回补评论（解析=${parsedComments.length}）`);
      if (DELAY) await new Promise((r) => setTimeout(r, DELAY));
      continue;
    }

    // 整帖候选链接合并成一次转链（与入库同口径：未配置平台零请求）
    const uniqueUrls = [];
    const keyToRaw = new Map();
    for (const t of targets) {
      for (const u of t.links) {
        const clean = trimCommentUrl(u);
        if (!clean) continue;
        const key = stripTrackingParams(clean) || clean;
        if (keyToRaw.has(key)) continue;
        keyToRaw.set(key, clean);
        uniqueUrls.push(clean);
      }
    }
    stats.linksFound += targets.reduce((n, t) => n + t.links.length, 0);

    // 与 comment-link-store.ts 同口径：convertAffiliateLinks 会把 t.cn / 3.cn 短链与
    // ?url= 中转页解析成官方落地页再交给 provider，结果的 rawUrl 是落地页而非原短链。
    // 显式记录「落地页 → 原始输入键」的唯一映射，只在映射无歧义时归位，绝不串写。
    const landingToKey = new Map();
    const ambiguousLandings = new Set();
    const aliasToOrigin = new Map();
    for (const key of keyToRaw.keys()) aliasToOrigin.set(normalizeLandingKey(key), key);
    const recordLanding = (inputKey, landingUrl) => {
      const originKey =
        aliasToOrigin.get(normalizeLandingKey(inputKey)) ?? normalizeLandingKey(inputKey);
      const landingKey = normalizeLandingKey(landingUrl);
      if (!landingKey || landingKey === originKey) return;
      const prev = landingToKey.get(landingKey);
      const prevOrigin = aliasToOrigin.get(landingKey);
      if ((prev && prev !== originKey) || (prevOrigin && prevOrigin !== originKey)) {
        ambiguousLandings.add(landingKey);
        landingToKey.delete(landingKey);
        aliasToOrigin.delete(landingKey);
        return;
      }
      if (ambiguousLandings.has(landingKey)) return;
      landingToKey.set(landingKey, originKey);
      aliasToOrigin.set(landingKey, originKey);
    };
    for (const [key, raw] of keyToRaw) recordLanding(key, embeddedTargetOf(raw));

    const trackedResolve = async (rawUrl, signal) => {
      const resolved = await resolveShortLink(rawUrl, signal);
      const finalUrl = String(resolved?.finalUrl ?? "").trim();
      if (finalUrl) recordLanding(rawUrl, finalUrl);
      return resolved;
    };

    let results = [];
    if (uniqueUrls.length) {
      try {
        results = await convertAffiliateLinks(uniqueUrls.join("\n"), {
          postId: Number(post.id),
          budgetMs: COMMENT_AFFILIATE_BUDGET_MS,
          resolveShortLink: trackedResolve,
          // ?url= 中转页不在 sourceUrls 推导的 origins 内；仅把 embeddedTargetOf 解包出的
          // 内层目标交给 affiliateExtraUrls 白名单筛后再转链。
          extraUrls: [...keyToRaw.values()].map(embeddedTargetOf).filter(Boolean),
          // 与评论入库同口径：禁用微博正文 permalink 解析，零 SSR 请求。
          weiboPost: COMMENT_DISABLED_WEIBO_POST,
        });
      } catch {
        results = [];
      }
    }
    const resultByKey = new Map();
    for (const result of results) {
      if (result.status !== "converted" || !result.targetUrl) continue;
      if (!isAllowedUrl(result.targetUrl, [])) continue;
      const rawUrl = String(result.rawUrl ?? "");
      const landingKey = normalizeLandingKey(rawUrl);
      const inputKey = stripTrackingParams(rawUrl) || rawUrl;
      const mappedKey =
        (landingKey ? landingToKey.get(landingKey) : undefined) ??
        (landingKey ? landingToKey.get(inputKey) : undefined);
      const key = mappedKey ?? (keyToRaw.has(inputKey) ? inputKey : "");
      // 歧义落地页不猜组；同一输入键先到先得，避免重复结果覆盖
      if (!key || resultByKey.has(key)) continue;
      resultByKey.set(key, result);
    }
    const singleKey = keyToRaw.size === 1 ? [...keyToRaw.keys()][0] : "";

    let postConverted = 0;
    let postWritten = 0;
    for (const target of targets) {
      for (let slot = 0; slot < target.links.length; slot++) {
        const raw = trimCommentUrl(target.links[slot]);
        if (!raw) continue;
        const key = stripTrackingParams(raw) || raw;
        const result = resultByKey.get(key) ?? (singleKey ? resultByKey.get(singleKey) : undefined);
        if (result) postConverted += 1;
        if (!APPLY) continue;
        try {
          insertLinkStmt.run(target.commentId, Number(post.id), slot, raw.slice(0, 2048));
          if (result) {
            updateLinkStmt.run(
              result.targetUrl,
              result.provider,
              result.label,
              target.commentId,
              slot
            );
          }
          postWritten += 1;
          stats.written += 1;
        } catch (err) {
          stats.writeFailed += 1;
          console.warn(`#${post.id} 写库失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    stats.converted += postConverted;
    console.log(
      `#${post.id} [${source.label}] 命中评论=${targets.length} 链接=${targets.reduce(
        (n, t) => n + t.links.length,
        0
      )} 可转链=${postConverted}${APPLY ? ` 写入=${postWritten}` : "（dry-run）"}`
    );
    if (DELAY) await new Promise((r) => setTimeout(r, DELAY));
  }
}

console.log(
  `\n汇总：扫描帖=${stats.postsScanned} 抓取成功=${stats.pagesFetched} 抓取失败=${stats.fetchFailed}` +
    ` 命中评论=${stats.commentsMatched} 未匹配评论=${stats.commentsUnmatched} 链接槽=${stats.linksFound}` +
    ` 可转链=${stats.converted}` +
    (APPLY ? ` 写入行=${stats.written} 写失败=${stats.writeFailed}` : "（dry-run，未写库）")
);
if (
  selected.includes("cjx8") &&
  !ALLOW_CJX8_FETCH &&
  process.env.CJX8_DETAIL_FETCH_DISABLED === "1"
) {
  console.log(
    "提示：cjx8 抓取已熔断（CJX8_DETAIL_FETCH_DISABLED=1），如需回补请显式加 --allow-cjx8-fetch。"
  );
}
db.close();
