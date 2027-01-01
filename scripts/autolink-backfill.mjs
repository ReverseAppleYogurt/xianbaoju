/**
 * 一次性回填：为近 7 天「真没链」的已发布帖按标题关键词搜拼多多唯一候选，现场生推广链写 post_links。
 *
 * 部署与执行（经宿主挂载卷 /srv/xianbaoju/data/ = 容器 /app/data/）：
 *   sudo install -D -m 644 /tmp/autolink-backfill.mjs /srv/xianbaoju/data/autolink-backfill.mjs
 *   sudo docker exec <active> node --experimental-strip-types /app/data/autolink-backfill.mjs [--apply] [--limit 200] [--sample 20] [--offset 0]
 *
 * 判据唯一来源：/app/src/lib/autolink.ts（readAutolinkConfig / autolinkGate / autolinkPdd /
 * isProductDomainRawUrl / isPddPromotionTarget），本脚本不复制任何匹配、搜索或转链逻辑。
 *
 * 安全边界：
 * - 默认 dry-run：readonly 连接，零写库、零 posts 写入（无需 FTS 注册）；仅 --apply 才事务内 INSERT。
 * - fail-closed：readAutolinkConfig() 为 null → exit 2，零请求零写库；
 *   写库前再校验 isPddPromotionTarget(targetUrl)，不过守卫绝不写。
 * - --apply 每帖独立事务 + 事务内幂等复检（同 post 已有 provider!='' 行或同 raw_url 即 skip），
 *   busy_timeout >= 10000；PDD QPS 限流由 pdd-union.ts 内置，逐帖串行调用即可。
 * - 只显式给 post_id / raw_url / target_url / provider，label 走列默认 '直达链接'（先 PRAGMA 核对）。
 */
import Database from "better-sqlite3";

import {
  AUTOLINK_SEARCH_PAGE_SIZE,
  autolinkGate,
  autolinkPdd,
  goodsPageUrl,
  isPddPromotionTarget,
  isProductDomainRawUrl,
  readAutolinkConfig,
} from "../src/lib/autolink.ts";
import { createFetchTransport, stripTrackingParams } from "../src/lib/jd-union.ts";
import { searchPddGoodsByKeyword } from "../src/lib/pdd-union.ts";

const DB_PATH_DEFAULT = "/app/data/zhxb.db";
const MAX_LIMIT = 1000;
const MAX_SAMPLE = 100;
const PROVIDER = "pdd";

/** 与 post_links 商品域口径一致的 SQL 粗过滤（主机名锚定到 URL 起始，避免误伤源页重定向链）；
 *  精确判据仍由 autolink.ts 的 isProductDomainRawUrl 在 JS 侧执行。 */
const PRODUCT_DOMAIN_GLOBS = [
  "jd.com",
  "taobao.com",
  "tmall.com",
  "yangkeduo.com",
  "pinduoduo.com",
  "uland.com",
]
  .flatMap((host) => [`http*://${host}/*`, `http*://*.${host}/*`])
  .map((glob) => `lower(trim(l.raw_url)) GLOB '${glob}'`)
  .join(" OR ");

function parseArgs(argv) {
  const opts = {
    apply: false,
    limit: 200,
    sample: 20,
    offset: 0,
    db: process.env.DB_PATH || DB_PATH_DEFAULT,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--limit" || arg === "--sample" || arg === "--offset" || arg === "--db") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`missing value for ${arg}`);
      }
      if (arg === "--db") {
        opts.db = value;
        continue;
      }
      if (!/^\d+$/.test(value)) throw new Error(`invalid integer for ${arg}: ${value}`);
      const num = Number(value);
      if (!Number.isSafeInteger(num)) throw new Error(`out of range for ${arg}: ${value}`);
      if (arg === "--limit") {
        if (num < 1 || num > MAX_LIMIT) throw new Error(`--limit must be 1..${MAX_LIMIT}`);
        opts.limit = num;
      } else if (arg === "--sample") {
        if (num > MAX_SAMPLE) throw new Error(`--sample must be 0..${MAX_SAMPLE}`);
        opts.sample = num;
      } else {
        opts.offset = num;
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const startedAt = Date.now();
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.log(
      JSON.stringify({
        ok: false,
        exit_code: 2,
        abort: "bad_arguments",
        message: String(error.message ?? error),
      })
    );
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(
      JSON.stringify({
        usage:
          "node --experimental-strip-types /app/data/autolink-backfill.mjs [--apply] [--limit 200] [--sample 20] [--offset 0] [--db /app/data/zhxb.db]",
        defaults: { mode: "dry-run", limit: 200, sample: 20, offset: 0, db: opts.db },
        limits: { limit: `1..${MAX_LIMIT}`, sample: `0..${MAX_SAMPLE}` },
      })
    );
    return;
  }

  const mode = opts.apply ? "apply" : "dry-run";
  const summary = {
    mode,
    scanned: 0,
    eligible: 0,
    gate_skip: 0,
    no_candidate: 0,
    ambiguous: 0,
    convert_failed: 0,
    target_rejected: 0,
    inserted: 0,
    errors: 0,
    elapsed_ms: 0,
    samples: [],
    // 审计补充字段
    would_insert: 0,
    skipped_idempotent: 0,
    skipped_provider: 0,
    skipped_product_domain: 0,
    reasons: {},
    error_details: [],
    limit: opts.limit,
    offset: opts.offset,
    sample_limit: opts.sample,
    db_path: opts.db,
    abort: null,
  };
  const bump = (reason) => {
    const key = String(reason || "unknown");
    summary.reasons[key] = (summary.reasons[key] ?? 0) + 1;
  };
  const finish = (code) => {
    summary.elapsed_ms = Date.now() - startedAt;
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = code;
  };

  /* 1. fail-closed：开关与上游凭据未就绪 → exit 2，零请求零写库（连 DB 都不打开） */
  const config = readAutolinkConfig();
  if (!config) {
    summary.abort = "autolink_config_missing";
    bump("disabled");
    finish(2);
    return;
  }

  /* 2. 打开 DB（默认 readonly；--apply 才可写）+ busy_timeout >= 10000 + 表结构核对 */
  let db;
  try {
    db = new Database(opts.db, { readonly: !opts.apply });
    try {
      db.pragma("busy_timeout = 10000");
    } catch {
      /* readonly 连接某些构建不允许设置 pragma；不影响只读语义 */
    }
    const linkCols = db.prepare("PRAGMA table_info(post_links)").all();
    const colNames = new Set(linkCols.map((c) => c.name));
    for (const required of ["post_id", "raw_url", "target_url", "provider"]) {
      if (!colNames.has(required)) throw new Error(`post_links.${required} column missing`);
    }
    const labelCol = linkCols.find((c) => c.name === "label");
    if (labelCol && labelCol.notnull && !labelCol.dflt_value) {
      throw new Error("post_links.label has NOT NULL without default '直达链接'");
    }
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    summary.abort = `db_open_or_schema_failed:${String(error.message ?? error).slice(0, 160)}`;
    finish(2);
    return;
  }

  /* 3. 候选集：近 7 天（北京时间校正）+ published + 无 provider!='' 行 + 无商品域 raw 链接 */
  const candidateSql = `
    SELECT p.id, p.title, p.content
    FROM posts p
    WHERE p.status = 'published'
      AND datetime(p.created_at, '+8 hours') >= datetime('now', '-7 days')
      AND NOT EXISTS (
        SELECT 1 FROM post_links l WHERE l.post_id = p.id AND l.provider != ''
      )
      AND NOT EXISTS (
        SELECT 1 FROM post_links l WHERE l.post_id = p.id AND (${PRODUCT_DOMAIN_GLOBS})
      )
    ORDER BY p.id DESC
    LIMIT ? OFFSET ?
  `;
  let candidates;
  try {
    candidates = db.prepare(candidateSql).all(opts.limit, opts.offset);
  } catch (error) {
    db.close();
    summary.abort = `candidate_query_failed:${String(error.message ?? error).slice(0, 160)}`;
    finish(2);
    return;
  }
  summary.scanned = candidates.length;

  // 批量取候选帖的现有链接，用 autolink.ts 的 isProductDomainRawUrl 做精确二次校验（与入库链路同口径）
  const linksByPost = new Map();
  if (candidates.length) {
    const placeholders = candidates.map(() => "?").join(", ");
    const linkRows = db
      .prepare(
        `SELECT post_id, provider, raw_url FROM post_links WHERE post_id IN (${placeholders})`
      )
      .all(...candidates.map((p) => p.id));
    for (const row of linkRows) {
      const list = linksByPost.get(row.post_id) ?? [];
      list.push(row);
      linksByPost.set(row.post_id, list);
    }
  }

  const insertStmt = opts.apply
    ? db.prepare(
        "INSERT INTO post_links (post_id, raw_url, target_url, provider) VALUES (?, ?, ?, ?)"
      )
    : null;
  const recheckStmt = opts.apply
    ? db.prepare("SELECT provider, raw_url FROM post_links WHERE post_id = ?")
    : null;

  /* 4. 逐帖串行：门槛 → autolinkPdd（唯一判据）→ 目标守卫 → 事务内幂等复检 + INSERT */
  for (const post of candidates) {
    try {
      const title = String(post.title ?? "").trim();
      const content = String(post.content ?? "");
      const existing = linksByPost.get(post.id) ?? [];

      if (existing.some((r) => String(r.provider ?? "") !== "")) {
        summary.skipped_provider += 1;
        bump("provider_link");
        continue;
      }
      if (existing.some((r) => isProductDomainRawUrl(String(r.raw_url ?? "")))) {
        summary.skipped_product_domain += 1;
        bump("product_domain_link");
        continue;
      }

      const gate = autolinkGate({ title, content });
      if (!gate.pass) {
        summary.gate_skip += 1;
        bump(gate.reason);
        continue;
      }
      summary.eligible += 1;

      // 归因位与入库链路同口径：post_<id>；config 显式传入，避免重复读配置
      const outcome = await autolinkPdd({
        title,
        content,
        postId: post.id,
        config,
        quiet: true,
        pdd: { subUnionId: `post_${post.id}` },
      });
      if (!outcome.link) {
        const reason = outcome.reason || "error";
        bump(reason);
        if (reason === "no_candidate") summary.no_candidate += 1;
        else if (reason === "ambiguous_candidates") summary.ambiguous += 1;
        else if (reason === "convert_failed") summary.convert_failed += 1;
        else if (reason === "target_rejected") summary.target_rejected += 1;
        else if (reason === "error" || reason === "disabled") summary.errors += 1;
        continue;
      }

      // 写库前最终守卫（autolinkPdd 内已校验，此处 fail-closed 二次确认）
      if (!isPddPromotionTarget(outcome.link.targetUrl)) {
        summary.target_rejected += 1;
        bump("target_rejected");
        continue;
      }

      const normalizedRaw = stripTrackingParams(outcome.link.rawUrl);
      const hasConflict = (rows) =>
        rows.some(
          (r) =>
            String(r.provider ?? "") !== "" ||
            stripTrackingParams(String(r.raw_url ?? "")) === normalizedRaw
        );
      if (hasConflict(existing)) {
        summary.skipped_idempotent += 1;
        bump("idempotent_skip");
        continue;
      }

      let effect;
      if (opts.apply) {
        const wrote = db.transaction(() => {
          // 事务内幂等复检，避免并发写入重复行
          if (hasConflict(recheckStmt.all(post.id))) return false;
          insertStmt.run(post.id, outcome.link.rawUrl, outcome.link.targetUrl, PROVIDER);
          return true;
        })();
        if (!wrote) {
          summary.skipped_idempotent += 1;
          bump("idempotent_skip");
          continue;
        }
        summary.inserted += 1;
        bump("linked");
        effect = "inserted";
      } else {
        summary.would_insert += 1;
        bump("would_insert");
        effect = "would_insert";
      }

      /* 拟挂链抽检明细：前 --sample 条，补 goods_name / 现价 / 推广链 host+pid。
         搜索走 pdd-union 同 key 缓存，不会额外打 PDD 网关；仅用于输出，不参与判定。 */
      if (summary.samples.length < opts.sample) {
        let goodsName = null;
        let goodsPriceYuan = null;
        try {
          const candidatesGoods = await searchPddGoodsByKeyword(
            gate.keyword,
            {
              config: config.pdd,
              subUnionId: `post_${post.id}`,
              transport: createFetchTransport(),
            },
            { pageSize: AUTOLINK_SEARCH_PAGE_SIZE }
          );
          const hit = candidatesGoods.find((g) => goodsPageUrl(g) === outcome.link.rawUrl) ?? null;
          goodsName = hit?.goodsName ?? null;
          goodsPriceYuan = hit?.priceYuan ?? null;
        } catch {
          /* 抽检补充信息失败不影响主流程 */
        }
        let targetHost = null;
        let targetPid = null;
        try {
          const parsed = new URL(outcome.link.targetUrl);
          targetHost = parsed.hostname;
          targetPid = parsed.searchParams.get("pid");
        } catch {
          /* ignore */
        }
        summary.samples.push({
          effect,
          post_id: post.id,
          title,
          keyword: gate.keyword,
          post_price_yuan: gate.postPrice,
          goods_name: goodsName,
          goods_price_yuan: goodsPriceYuan,
          target_host: targetHost,
          target_pid: targetPid,
          raw_url: outcome.link.rawUrl,
          target_url: outcome.link.targetUrl,
        });
      }
    } catch (error) {
      summary.errors += 1;
      bump("error");
      summary.error_details.push({
        post_id: post?.id ?? null,
        reason: String(error?.message ?? error).slice(0, 160),
      });
    }
  }

  db.close();
  finish(0);
}

await main();
