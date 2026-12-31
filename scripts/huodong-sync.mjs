#!/usr/bin/env node
/**
 * 大促活动自动同步 CLI 运行器（薄壳，核心逻辑全部复用 src/lib/huodong-sync.ts）。
 *
 * 用法：
 *   node --experimental-strip-types scripts/huodong-sync.mjs            # dry-run（默认：只输出计划与统计，不写库）
 *   node --experimental-strip-types scripts/huodong-sync.mjs --apply    # 实际写库
 *   node --experimental-strip-types scripts/huodong-sync.mjs --help     # 本帮助
 *
 * 退出码：
 *   0  成功（含全平台 skipped/空数据：skipped 与空数据不影响退出码，dry-run 正常跑完即 0）
 *   1  硬失败（核心库调用抛错 / --apply 写库抛错 / 数据库文件不存在或打不开）
 *   2  参数错误（未知参数）
 *   3  核心库未就绪（src/lib/huodong-sync.ts 缺失 / 加载失败 / 未导出 runHuodongSyncOnce）
 *
 * 设计约定（与 scripts/auto-prune-activities.mjs / scripts/affiliate-report.mjs 同风格）：
 *  - 不读取任何 .env* 文件：进程环境变量由运行方（cron / compose / 手动 export）注入。
 *  - 零新增第三方依赖，仅 node 内置 + 复用 src/lib。
 *  - 核心库正在并行开发：动态 import + try/catch，库缺失时不 crash，打印提示并 exit 3。
 *  - --apply 时由本脚本注入 better-sqlite3 依赖（deps.db）：node ESM 直跑解析不了 db.ts
 *    内部扩展名省略的 import，核心库不能在直跑环境懒加载 Next 侧 db；dry-run 不开数据库。
 *    路径解析对齐 scripts/auto-prune-activities.mjs：env DB_PATH 优先，缺省 data/zhxb.db；
 *    WAL 语义不动。文件不存在/打不开 → 中文报错 exit 1，db.close() 走 try/finally。
 *  - 输出：中文人类可读日志（stdout）+ 最后一行单行 JSON 摘要（供 cron/CI 机器解析）。
 */
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

const argv = process.argv.slice(2);
const KNOWN_FLAGS = new Set(["--apply", "--help", "-h"]);
const apply = argv.includes("--apply");
const wantsHelp = argv.includes("--help") || argv.includes("-h");
const unknown = argv.filter((a) => !KNOWN_FLAGS.has(a));

const USAGE = `大促活动自动同步 CLI

用法：
  node --experimental-strip-types scripts/huodong-sync.mjs            # dry-run（默认）
  node --experimental-strip-types scripts/huodong-sync.mjs --apply    # 实际写库
  node --experimental-strip-types scripts/huodong-sync.mjs --help     # 本帮助

参数：
  --apply   真正写库；不带该参数时一律 dry-run，只输出计划与统计
  --help    打印本帮助（-h 等价）

退出码：
  0  成功（含全平台 skipped/空数据：skipped 与空数据不影响退出码，dry-run 正常跑完即 0）
  1  硬失败（核心库调用抛错 / --apply 写库抛错 / 数据库文件不存在或打不开）
  2  参数错误（未知参数）
  3  核心库未就绪（src/lib/huodong-sync.ts 缺失或加载失败）

说明：本脚本不读取 .env*，环境变量由运行方注入；日志为中文人类可读行，最后一行是单行 JSON 摘要。`;

if (unknown.length > 0) {
  console.error(`[huodong-sync] 不支持的参数：${unknown.join(" ")}`);
  console.error(USAGE);
  process.exit(2);
}
if (wantsHelp) {
  console.log(USAGE);
  process.exit(0);
}

const log = (...args) => console.log(...args);
const oneLine = (obj) => JSON.stringify(obj);
const mode = apply ? "apply" : "dry-run";

log(`[huodong-sync] 模式：${apply ? "apply（写库）" : "dry-run（只输出计划与统计，不写库）"}`);
log(`[huodong-sync] 开始时间：${new Date().toISOString()}`);

/* 核心库动态加载：并行开发期库可能尚未存在，缺失时 exit 3 而不是 crash。 */
let runHuodongSyncOnce;
try {
  const mod = await import(new URL("../src/lib/huodong-sync.ts", import.meta.url).href);
  runHuodongSyncOnce = mod.runHuodongSyncOnce;
} catch (err) {
  const reason = err instanceof Error ? err.message : String(err);
  console.error(
    `[huodong-sync] huodong-sync 核心库未就绪（src/lib/huodong-sync.ts 加载失败）：${reason}`
  );
  console.log(
    oneLine({ mode, ok: false, exit: 3, error: "huodong-sync 核心库未就绪", detail: reason })
  );
  process.exit(3);
}
if (typeof runHuodongSyncOnce !== "function") {
  console.error(
    "[huodong-sync] huodong-sync 核心库未就绪：src/lib/huodong-sync.ts 未导出 runHuodongSyncOnce"
  );
  console.log(
    oneLine({
      mode,
      ok: false,
      exit: 3,
      error: "huodong-sync 核心库未就绪",
      detail: "missing export runHuodongSyncOnce",
    })
  );
  process.exit(3);
}

/* 核心库最终契约（Root 已拍板）：
 * runHuodongSyncOnce(opts?: { apply?: boolean; deps?: { db?: HuodongSyncDbDeps; ... } })，
 * HuodongSyncDbDeps = { one(sql, params?) => 行对象|undefined; transaction(fn) => 同步事务包裹 }。
 * apply=true 且未传 deps.db 时核心库会懒加载 Next 侧 db（node 直跑环境会炸），
 * 所以本脚本在 --apply 时必须自己构造 deps.db；dry-run 不需要 db。
 * 返回形态：{ ranAt, applied, plan, jd:{fetched,converted,upserted,skipped:[reason,...]},
 * pdd:{...}, tb:{...} }（skipped reason 例：jd_union_not_configured / api 报错文案）。 */
const STATUS_ALIASES = {
  skip: "skipped",
  skipped: "skipped",
  ok: "ok",
  success: "ok",
  failed: "failed",
  error: "failed",
};
const CONFIG_SKIP_RE = /not_configured|disabled|not_enabled|no_credentials|missing_/;
const PLATFORM_KEYS = [
  ["jd", "京东"],
  ["pdd", "拼多多"],
  ["tb", "淘宝"],
];

const derivePlatform = (key, zhName, stats) => {
  const s = stats && typeof stats === "object" ? stats : {};
  const fetched = Number(s.fetched ?? 0) || 0;
  const converted = Number(s.converted ?? 0) || 0;
  const upserted = Number(s.upserted ?? 0) || 0;
  const reasons = (Array.isArray(s.skipped) ? s.skipped : []).filter(Boolean).map(String);
  /* status 派生：配置类 skipped → skipped；有抓取/入库 → ok；
   * fetched=0 且无配置类 reason（接口报错/空日历等）→ ok 但日志标注「未取到活动」，不虚报也不硬失败。 */
  let status;
  let note = null;
  if (fetched === 0 && reasons.length > 0 && reasons.every((r) => CONFIG_SKIP_RE.test(r))) {
    status = "skipped";
    note = reasons.join("；");
  } else if (fetched > 0 || upserted > 0) {
    status = "ok";
  } else {
    status = "ok";
    note = "未取到活动";
  }
  return { platform: key, zhName, status, fetched, converted, upserted, note, reasons };
};
const normalizeWrapped = (entry, fallbackName) => {
  const e = entry && typeof entry === "object" ? entry : {};
  const declared = e.status ?? e.state ?? (e.error ? "failed" : e.ok === false ? "failed" : null);
  const p = derivePlatform(
    String(e.platform ?? e.name ?? fallbackName),
    String(e.platform ?? e.name ?? fallbackName),
    e
  );
  if (declared != null) {
    const mapped = STATUS_ALIASES[String(declared).toLowerCase()] ?? "failed";
    p.status = mapped;
    if (mapped === "failed" && p.reasons.length === 0 && e.error != null) p.note = String(e.error);
  }
  return p;
};
const extractPlatforms = (result) => {
  if (!result || typeof result !== "object") return [];
  /* 优先识别顶层 jd/pdd/tb 键（真实契约形态）。 */
  const top = PLATFORM_KEYS.filter(([k]) => k in result).map(([k, zh]) =>
    derivePlatform(k, zh, result[k])
  );
  if (top.length > 0) return top;
  /* 兜底：容忍 { platforms|results|items: [...] | {键: 值} } 包装形态（保留不删）。 */
  const src = result.platforms ?? result.results ?? result.items ?? null;
  if (Array.isArray(src))
    return src.map((p, i) => normalizeWrapped(p, p?.platform ?? `platform#${i + 1}`));
  if (src && typeof src === "object")
    return Object.entries(src).map(([k, v]) => normalizeWrapped(v, k));
  return [];
};

log(`[huodong-sync] 调用 runHuodongSyncOnce({ apply: ${apply} }) …`);

/* --apply：本脚本注入 better-sqlite3 依赖（路径解析对齐 auto-prune-activities.mjs）；
 * dry-run 不开数据库。 */
const dbPath = path.resolve(process.cwd(), process.env.DB_PATH ?? "data/zhxb.db");
let deps;
let db = null;
if (apply) {
  if (!fs.existsSync(dbPath)) {
    console.error(`[huodong-sync] 数据库文件不存在：${dbPath}（可用环境变量 DB_PATH 指定）`);
    console.log(oneLine({ mode, ok: false, exit: 1, error: `数据库文件不存在：${dbPath}` }));
    process.exit(1);
  }
  try {
    db = new Database(dbPath, { fileMustExist: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[huodong-sync] 数据库打不开：${dbPath}（${reason}）`);
    console.log(
      oneLine({ mode, ok: false, exit: 1, error: `数据库打不开：${dbPath}`, detail: reason })
    );
    process.exit(1);
  }
  db.pragma("busy_timeout = 10000");
  log(`[huodong-sync] 数据库：${dbPath}（better-sqlite3，WAL 语义不变）`);
  deps = {
    db: {
      // 按语句是否返回数据区分读写：核心库把 UPSERT 写语句也走 one()，
      // better-sqlite3 对不返回数据的语句调 .get() 会抛
      // "This statement does not return data"，所以用 statement.reader 分流。
      one: (sql, params = []) => {
        const st = db.prepare(sql);
        return st.reader ? st.get(...params) : (st.run(...params), undefined);
      },
      transaction: (fn) => db.transaction(fn)(), // fn 必须同步
    },
  };
}

let result;
try {
  try {
    result = await runHuodongSyncOnce({ apply, deps });
  } finally {
    if (db) {
      db.close();
      db = null;
    }
  }
} catch (err) {
  const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  console.error(`[huodong-sync] 核心库执行失败：${reason}`);
  console.log(oneLine({ mode, ok: false, exit: 1, counts: null, error: reason }));
  process.exit(1);
}

const platforms = extractPlatforms(result);
const counts = { ok: 0, skipped: 0, failed: 0 };
for (const p of platforms) counts[p.status] = (counts[p.status] ?? 0) + 1;

log(`[huodong-sync] === 平台执行结果 ===`);
for (const p of platforms) {
  const stats = `fetched=${p.fetched} converted=${p.converted} upserted=${p.upserted}`;
  const notes = [];
  if (p.note) notes.push(p.note);
  if (p.status !== "skipped" && p.reasons.length > 0)
    notes.push(`skipped: ${p.reasons.join(", ")}`);
  log(`  ${p.zhName}：${p.status}${notes.length > 0 ? `（${notes.join("；")}）` : ""} ${stats}`);
}
if (platforms.length === 0) {
  log("  核心库没有返回任何平台结果（无法确认任何同步动作），按硬失败处理。");
}
log(
  `[huodong-sync] 汇总：平台 ${platforms.length} 个，成功 ${counts.ok}，跳过 ${counts.skipped}，失败 ${counts.failed}；` +
    (apply ? "已写库" : "dry-run，未写库")
);
log(`[huodong-sync] 结束时间：${new Date().toISOString()}`);

/* 退出码新语义（Root 已拍板）：平台 skipped/空数据不影响退出码——dry-run 正常跑完即 exit 0；
 * 只有核心库抛错 / --apply 写库抛错（均在上面的 catch 里）才 exit 1。 */
console.log(
  oneLine({
    mode,
    ok: counts.failed === 0,
    exit: 0,
    counts,
    platforms: platforms.map(({ platform, status, note }) => ({
      platform,
      status,
      ...(note ? { note } : {}),
    })),
    stats: result ?? null,
  })
);
process.exit(0);
