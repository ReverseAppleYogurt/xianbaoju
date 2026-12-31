/**
 * 存量帖子的联盟转链回填（默认 dry-run，只读库）。
 *
 * 用法：
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/affiliate-backfill.mjs --resolve --limit 20
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/affiliate-backfill.mjs --limit 50
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/affiliate-backfill.mjs --limit 50 --apply
 *   node --experimental-strip-types --env-file-if-exists=.env.local scripts/affiliate-backfill.mjs --ids 123,456 --apply
 *
 * 定向参数：
 *   --ids 123,456       只处理指定帖子 id（正整数，逗号/空白分隔，去重，最多 500 个）；仍受 published/候选模式约束
 *   --provider jd|pdd|tb|all  只让指定 provider（且其 *_ENABLED=1）参与本轮回填，默认 all
 *   --budget-ms 20000   覆盖单帖转链预算（1-120000 毫秒正整数，默认沿用 affiliate.ts 的 8000），供淘宝抓页放宽
 *
 * 三种模式：
 *   --resolve  只解析短链（不需要任何联盟凭据），验证 u.jd.com → item.jd.com 这一步是否通
 *   （默认）   走真实转链，未配置的平台零请求，输出会显示 disabled
 *   --apply    把 converted 的链接写进 post_links（幂等：同 post+raw_url 不重复插）
 *
 * 这是独立脚本：直接开 better-sqlite3，不经过 src/lib/db.ts。
 * 只写 post_links，不写 posts，所以不依赖 db.ts 里注册的自定义函数。
 */
import path from "node:path";

import Database from "better-sqlite3";

import { convertAffiliateLinks } from "../src/lib/affiliate.ts";
import { parseJdShortLinks, stripTrackingParams } from "../src/lib/jd-union.ts";
import { isJdLandingPage, resolveShortLink } from "../src/lib/shortlink.ts";

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);

/**
 * 定向回填：--ids 123,456（支持逗号/空白分隔，也兼容 --ids=123,456）。
 * 只接受正整数并去重；非法输入、空值或去重后数量 > 500 直接 exit 2，
 * 此时不打开数据库、不发请求、不写库。未传 --ids 返回 null，SQL 与行为保持原样。
 */
const MAX_TARGET_IDS = 500;
const parseTargetIds = () => {
  const rawValues = [];
  let found = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ids") {
      found = true;
      // 逗号/空白分隔：吃掉后面所有非 --flag 参数（`--ids 2,3`、`--ids "2 3"`、`--ids 2 3` 均可）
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
      console.error(
        `--ids 参数非法：${JSON.stringify(token)} 不是正整数。用法：--ids 123,456（正整数，逗号/空白分隔，最多 500 个）`
      );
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
const RESOLVE_ONLY = has("--resolve");
// 只处理「整帖还没有任何 provider 行」的帖子：用于定向补存量积压。
// 注意这是整帖粒度：部分链接已转的帖子会被跳过，剩余链接仍留给常规回填。
const ONLY_MISSING = has("--only-missing");
/**
 * 单选项取值：同时兼容 `--name value` 与 `--name=value`。
 * 未传返回 null；传了但值为空或吞到下一个 --flag 也返回空串，交由各自校验器 exit 2。
 */
const optionValue = (name) => {
  let found = false;
  let raw = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === name) {
      found = true;
      const next = argv[i + 1] ?? "";
      raw = next.startsWith("--") ? "" : next;
    } else if (arg.startsWith(`${name}=`)) {
      found = true;
      raw = arg.slice(name.length + 1);
    }
  }
  return found ? raw : null;
};

// 定向 --ids 未显式给 --limit 时默认取指定 ids 数量（仍受 MAX_TARGET_IDS=500 上限约束），
// 否则 --ids 超过 50 个会被默认 LIMIT 50 静默截断；显式 --limit 保持原口径。
const DEFAULT_LIMIT = TARGET_IDS ? Math.min(TARGET_IDS.length, MAX_TARGET_IDS) : 50;
/** 单轮回填条数上限：只接受 1-MAX_LIMIT 正整数，小数进入 SQLite LIMIT 会触发 datatype mismatch */
const MAX_LIMIT = 10_000;
const LIMIT = (() => {
  const raw = optionValue("--limit");
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    console.error(
      `--limit 参数非法：${JSON.stringify(raw)} 不是正整数。用法：--limit 50（1-${MAX_LIMIT}）`
    );
    process.exit(2);
  }
  const n = Number(raw);
  if (n > MAX_LIMIT) {
    console.error(`--limit 超出上限：${n}，最多 ${MAX_LIMIT}。`);
    process.exit(2);
  }
  return n;
})();

const PROVIDERS = ["jd", "pdd", "tb"];
/** 本轮 provider 过滤：默认 all；非法值在打开数据库前 exit 2。 */
const SELECTED_PROVIDER = (() => {
  const raw = optionValue("--provider");
  if (raw === null) return "all";
  if (!["all", ...PROVIDERS].includes(raw)) {
    console.error(`--provider 参数非法：${JSON.stringify(raw)}。用法：--provider jd|pdd|tb|all`);
    process.exit(2);
  }
  return raw;
})();

/** 模式行展示用的默认预算（与 affiliate.ts 的 DEFAULT_BUDGET_MS 同值）；未传 --budget-ms 时不注入 opts.budgetMs。 */
const DEFAULT_BUDGET_MS = 8_000;
/** 单帖转链预算上限（毫秒）：防止误输把单帖预算拉到分钟级，拖慢整轮回填 */
const MAX_BUDGET_MS = 120_000;
/** 单帖转链预算覆盖：1-MAX_BUDGET_MS 正整数毫秒，非法或越界在打开数据库前 exit 2。 */
const BUDGET_MS = (() => {
  const raw = optionValue("--budget-ms");
  if (raw === null) return null;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    console.error(
      `--budget-ms 参数非法：${JSON.stringify(raw)} 不是正整数。用法：--budget-ms 20000（1-${MAX_BUDGET_MS}）`
    );
    process.exit(2);
  }
  const ms = Number(raw);
  if (ms > MAX_BUDGET_MS) {
    console.error(`--budget-ms 超出上限：${ms}ms，最多 ${MAX_BUDGET_MS}ms（120s）。`);
    process.exit(2);
  }
  return ms;
})();

const DB_PATH = process.env.DB_PATH || path.join("data", "zhxb.db");

/**
 * 归因日志只放行白名单代码字段（reason / ErrorCode / errorCode / subCode），
 * 绝不输出 message、rawUrl、targetUrl、sign、pid 或任何凭证；避免脱敏诊断被原样回显。
 */
const SAFE_REASON_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const safeReasonToken = (value) => {
  const token = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  return SAFE_REASON_RE.test(token) ? token : "";
};
const collectSafeReasons = (...objects) => {
  const out = [];
  const seen = new Set();
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") continue;
    for (const key of ["reason", "ErrorCode", "errorCode", "subCode"]) {
      const token = safeReasonToken(obj[key]);
      const entry = key === "reason" ? token : token ? `${key}=${token}` : "";
      if (entry && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
  }
  return out.slice(0, 8);
};
const safeProvider = (provider) => safeReasonToken(provider) || "-";

const db = new Database(DB_PATH, { readonly: !APPLY });
// 线上库与 web 进程共用同一个 SQLite 文件：better-sqlite3 默认 busy_timeout=0，
// 写入撞上应用写锁会直接 SQLITE_BUSY 并让整轮回填中断（实测 3000 帖批次跑到 966 行崩）。
db.pragma("busy_timeout = 5000");

// 老库可能还没有 provider 列（应用启动时 defaults.ts 才补）：脚本自己判断，避免直接崩
const linkColumns = db
  .prepare("PRAGMA table_info(post_links)")
  .all()
  .map((c) => c.name);
const HAS_PROVIDER = linkColumns.includes("provider");

// 老库可能还没有 source_url 列；缺列时给空串，仍有正文链接可回填，
// 但不会再因 SELECT source_url 直接崩掉（与 provider 列的老库兼容思路一致）。
const postColumns = db
  .prepare("PRAGMA table_info(posts)")
  .all()
  .map((c) => c.name);
const HAS_SOURCE_URL = postColumns.includes("source_url");
const SOURCE_URL_EXPR = HAS_SOURCE_URL ? "source_url" : "'' AS source_url";

// 老库还没 provider 列时不能 --apply：写进去的行 provider 为空，/go 会把自有推广短链
// 当成上游归因拦回详情页（点了等于没点）。先启动一次应用（defaults.ts 会补列）再回填。
if (APPLY && !HAS_PROVIDER) {
  console.error(
    "库里没有 post_links.provider 列：请先启动一次应用（npm run dev:restart 或 docker compose up）自动补列，再跑 --apply。"
  );
  console.error("（可以先用 --resolve 验证解析是否正常，不写任何数据。）");
  process.exit(2);
}

// 用于把「平台没配」和「配了但这帖没有可转链接」分开报，避免误导性输出；
// 同时作为本轮允许参与转链的 provider 白名单（--provider 只做交集过滤，不放宽 *_ENABLED=1）。
const enabledProviders = [
  process.env.JD_UNION_ENABLED === "1" ? "jd" : "",
  process.env.PDD_UNION_ENABLED === "1" ? "pdd" : "",
  process.env.TB_UNION_ENABLED === "1" ? "tb" : "",
]
  .filter(Boolean)
  .filter((provider) => SELECTED_PROVIDER === "all" || provider === SELECTED_PROVIDER);

// 候选只按「正文里有可转链形态」筛选，不再按帖 NOT EXISTS 排除：
// 一条帖子部分链接已转、部分未转时，整帖排除会永久漏掉剩余链接。
// 是否重复改为在下面逐条结果里按归一化 raw_url 判定（与 ingest.ts:415 同口径）。
// 通用短链域按 `://域名/` 前缀匹配：`%t.cn%` 会误伤 test.cn / xxx.t.cn.com，带协议前缀才准。
// --only-missing 是整帖粒度：只挑「没有任何 provider 行」的帖子，用于定向补存量积压。
const ONLY_MISSING_SQL =
  ONLY_MISSING && HAS_PROVIDER
    ? `AND NOT EXISTS (SELECT 1 FROM post_links l WHERE l.post_id = posts.id AND l.provider <> '')`
    : "";
if (ONLY_MISSING && !HAS_PROVIDER) {
  console.error("--only-missing 需要 post_links.provider 列；老库请先启动一次应用再跑。");
  process.exit(2);
}
// 正文与 source_url 共用同一组候选模式：短链/通用短链域按 `://域名/` 前缀匹配，
// `%3.cn%` 收紧为 `%://3.cn/%` 避免 tb3.cn 假阳性；`.m` 移动域单独列出。
const CANDIDATE_PATTERNS = [
  "%u.jd.com%",
  "%://3.cn/%",
  "%item.jd.com%",
  "%item.m.jd.com%",
  "%pro.jd.com%",
  "%pro.m.jd.com%",
  "%jingfen.jd.com%",
  "%jingfen.m.jd.com%",
  "%/link/%",
  "%/go/%",
  "%pinduoduo.com%",
  "%yangkeduo.com%",
  "%taobao.com%",
  "%tmall.com%",
  "%tb.cn%",
  "%://t.cn/%",
  "%://dwz.cn/%",
  "%://url.cn/%",
  "%://suo.im/%",
  "%://sourl.cn/%",
  "%://w.url.cn/%",
];
const CONTENT_CANDIDATE_SQL = CANDIDATE_PATTERNS.map((p) => `content LIKE '${p}'`).join(" OR ");
// 老库可能没有 source_url 列：不能拼该条件，否则 WHERE 直接报 no such column。
const SOURCE_URL_CANDIDATE_SQL = HAS_SOURCE_URL
  ? ` OR ${CANDIDATE_PATTERNS.map((p) => `source_url LIKE '${p}'`).join(" OR ")}`
  : "";
// 定向 --ids：只在 WHERE 追加 id IN (?,...)，仍受 status='published' 与候选链接模式约束，
// 不允许绕过任何既有条件；未传 --ids 时为空串，SQL 与行为完全不变。
const TARGET_IDS_SQL = TARGET_IDS ? `AND id IN (${TARGET_IDS.map(() => "?").join(", ")})` : "";
const CANDIDATE_SQL = `
  SELECT id, platform, title, content, ${SOURCE_URL_EXPR}
    FROM posts
   WHERE status = 'published'
     AND (${CONTENT_CANDIDATE_SQL}${SOURCE_URL_CANDIDATE_SQL})
     ${ONLY_MISSING_SQL}
     ${TARGET_IDS_SQL}
   ORDER BY id DESC
   LIMIT ?
`;

const rows = db.prepare(CANDIDATE_SQL).all(...(TARGET_IDS ? [...TARGET_IDS, LIMIT] : [LIMIT]));
console.log(
  `模式=${RESOLVE_ONLY ? "resolve-only" : APPLY ? "APPLY" : "dry-run"}` +
    `${ONLY_MISSING ? "+only-missing" : ""}${TARGET_IDS ? `  定向ids=${TARGET_IDS.length}` : ""}` +
    `  provider=${SELECTED_PROVIDER}(${enabledProviders.join("/") || "无"})` +
    `  budgetMs=${BUDGET_MS ?? DEFAULT_BUDGET_MS}` +
    `  库=${DB_PATH}  候选=${rows.length}` +
    `${HAS_PROVIDER ? "" : "（老库无 provider 列，按 label 过滤）"}`
);

// 取整帖所有链接行，在 JS 里用 stripTrackingParams 归一化判重：
// post_links 无唯一索引，且落库键与 convertAffiliateLinks 返回的 rawUrl 常有 utm/hash 差异。
const findLinks = db.prepare(
  `SELECT id, raw_url, target_url, label${HAS_PROVIDER ? ", provider" : ""}
     FROM post_links WHERE post_id = ?`
);
const isConvertedLink = (link) =>
  HAS_PROVIDER ? Boolean(link.provider) : /^去.*购买$/.test(String(link.label ?? ""));
const updateLink = db.prepare(
  `UPDATE post_links SET target_url = ?, label = ?${HAS_PROVIDER ? ", provider = ?" : ""} WHERE id = ?`
);
const insertLink = db.prepare(
  `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks${HAS_PROVIDER ? ", provider" : ""})
   VALUES (?, ?, ?, ?, 0${HAS_PROVIDER ? ", ?" : ""})`
);

// 正文里的同源中转页候选（相对 /link/<id>、/go/<id>，或已带绝对 URL 的同源中转页），
// 按 source_url 的 origin 还原成绝对 URL 后交给 resolveSourceRedirects 跟随解析。
// 只接受 http(s) 且能由 source_url 解析出的 origin；无效 origin 返回空数组（行为不变）。
// 最多还原 8 条；affiliate.ts:189 的 8 条上限覆盖整个 extraUrls（含 source_url），
// 不是在 source_url 之外另给 8 条；source_url 自身不算还原出的候选。
const MAX_SOURCE_REDIRECTS = 8;
const SOURCE_REDIRECT_PATH_RE = /^\/(?:link|go)\/\d+(?:\/|\?|$)/;
const REDIRECT_TOKEN_RE =
  /(https?:\/\/[^\s<>"'\u201c\u201d\u2018\u2019()]+|\/(?:link|go)\/\d+(?:[/?][^\s<>"'\u201c\u201d\u2018\u2019()]+)?)/g;

function sourceRedirectCandidates(content, sourceUrl) {
  let origin;
  let sourceHref;
  try {
    const parsed = new URL(String(sourceUrl ?? "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];
    origin = parsed.origin;
    sourceHref = parsed.href;
  } catch {
    return [];
  }

  const text = typeof content === "string" ? content : "";
  if (!text) return [];

  const out = [];
  const seen = new Set([sourceHref]);
  for (const match of text.matchAll(REDIRECT_TOKEN_RE)) {
    if (out.length >= MAX_SOURCE_REDIRECTS) break;
    const token = match[0].slice(0, 800);
    let absolute;
    try {
      absolute = /^https?:\/\//i.test(token) ? new URL(token) : new URL(token, origin);
    } catch {
      continue;
    }
    if (absolute.protocol !== "http:" && absolute.protocol !== "https:") continue;
    if (absolute.origin !== origin) continue;
    if (!SOURCE_REDIRECT_PATH_RE.test(absolute.pathname)) continue;
    if (seen.has(absolute.href)) continue;
    seen.add(absolute.href);
    out.push(absolute.href);
  }
  return out;
}

let converted = 0;
let unresolved = 0;
let failed = 0;
let written = 0;
let writeFailed = 0;
let duplicate = 0;

for (const row of rows) {
  const title = String(row.title || "").slice(0, 36);
  if (RESOLVE_ONLY) {
    const hits = parseJdShortLinks(row.content)
      .filter((h) => h.supported)
      .slice(0, 2);
    if (!hits.length) continue;
    for (const hit of hits) {
      const resolved = await resolveShortLink(hit.rawUrl, AbortSignal.timeout(8000)).catch(
        () => null
      );
      const landing = resolved?.finalUrl ?? "";
      const mark = landing ? (isJdLandingPage(landing) ? "[可转链]" : "[非商品页]") : "[解析失败]";
      console.log(`#${row.id} ${mark} ${hit.rawUrl} -> ${landing.slice(0, 100) || "-"} | ${title}`);
    }
    continue;
  }

  const sourceRedirects = sourceRedirectCandidates(row.content, row.source_url);
  const diagnostics = [];
  const results = await convertAffiliateLinks(row.content, {
    postId: row.id,
    // 未传 --budget-ms 时不注入，完全沿用 affiliate.ts 既有默认预算；
    // 显式传值时只覆盖本轮回填的单帖预算（affiliate.ts 内部仍保证下限 50ms）。
    ...(BUDGET_MS !== null ? { budgetMs: BUDGET_MS } : {}),
    // 未选中的 provider 显式传 config:null，覆盖 affiliate.ts 内部的 env 读取，
    // 保证 --provider 过滤后该路零请求、零结果；选中的仍走原 env 配置。
    ...(enabledProviders.includes("jd") ? {} : { jd: { config: null } }),
    ...(enabledProviders.includes("tb") ? {} : { tb: { config: null } }),
    // 与 ingest 同口径：同源 /link/<id> 由 extraUrls 提供候选、sourceUrls 提供 origin，才允许跟随解析成京东商品页。
    extraUrls: [...new Set([row.source_url, ...sourceRedirects])],
    sourceUrls: [row.source_url],
    // 捕获拼多多脱敏诊断（如 detail_goods_id_list_deprecated），供 unresolved/failed 归因。
    pdd: {
      ...(enabledProviders.includes("pdd") ? {} : { config: null }),
      onDiagnostic: (info) => diagnostics.push(info),
    },
  });
  if (!results.length) {
    // 区分「平台没配」和「配了但这帖没有可转的链接」，否则会误导成「三平台均未配置」
    console.log(
      `#${row.id} 无可转链接（已启用：${enabledProviders.join("/") || "无"}） | ${title}`
    );
    continue;
  }
  for (const result of results) {
    if (result.status === "converted" && result.targetUrl) {
      const key = stripTrackingParams(result.rawUrl);
      const links = findLinks.all(row.id);
      // 已转链的同链接直接跳过：重复转链既浪费 API，也会把点击拆到多行。
      if (
        links.some((link) => isConvertedLink(link) && stripTrackingParams(link.raw_url) === key)
      ) {
        duplicate++;
        continue;
      }
      converted++;
      if (APPLY) {
        // 同 post+归一化 raw_url 已有原链行时原地升级（详情页只渲染 links[0]，不能插第二行）
        const existing = links.find((link) => stripTrackingParams(link.raw_url) === key);
        try {
          const info = existing
            ? updateLink.run(
                result.targetUrl,
                result.label,
                ...(HAS_PROVIDER ? [result.provider] : []),
                existing.id
              )
            : insertLink.run(
                row.id,
                stripTrackingParams(result.rawUrl) || result.rawUrl,
                result.targetUrl,
                result.label,
                ...(HAS_PROVIDER ? [result.provider] : [])
              );
          if (info.changes > 0) written++;
        } catch (error) {
          // 单条写失败（锁竞争等）只丢这一条，不中断整轮回填；busy_timeout 已兜住绝大多数情况
          writeFailed++;
          console.warn(`#${row.id} 写库失败：${error?.message ?? error}`);
          continue;
        }
      }
      console.log(
        `#${row.id} [${result.provider}] ${result.label} ${result.targetUrl.slice(0, 90)}`
      );
    } else if (result.status === "unresolved") {
      unresolved++;
      const reasons = collectSafeReasons(result, ...diagnostics).join(",") || "-";
      console.log(`#${row.id} [${safeProvider(result.provider)}] unresolved reason=${reasons}`);
    } else {
      failed++;
      const reasons = collectSafeReasons(result, ...diagnostics).join(",") || "-";
      console.log(`#${row.id} [${safeProvider(result.provider)}] failed reason=${reasons}`);
    }
  }
}

console.log(
  `\n汇总：converted=${converted} unresolved=${unresolved} failed=${failed} duplicate=${duplicate}` +
    (APPLY ? ` 写入=${written} 写失败=${writeFailed}` : "（dry-run，未写库）")
);
// 部分写失败要让 cron/CI 感知：不能把整轮回填静默标成 exit 0。
if (APPLY && writeFailed > 0) process.exitCode = 1;
db.close();
