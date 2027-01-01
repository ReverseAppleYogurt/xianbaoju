#!/usr/bin/env node
/**
 * 独立写库脚本 FTS 自定义函数注册门禁（docs/ci-suggestions.md #65）。
 *
 * 背景：scripts/*.mjs 直连 better-sqlite3 写 posts 时，真实库的 posts_fts_ai / posts_fts_au
 * 触发器调用自定义函数 cjk_tokens()，未注册会在 --apply 时抛
 * `SqliteError: no such function: cjk_tokens` 并整体回滚（BUG经验录 21.2 第二次复发）。
 *
 * 判据：扫 <dir>/*.mjs，凡同时满足
 *   1) import better-sqlite3；
 *   2) 存在真实 `UPDATE / INSERT INTO / DELETE FROM ... posts` 语句（忽略注释与非 SQL 字符串误报）
 * 的文件，必须出现 `registerFtsFunctions` 或 `SqlJsCompat`，或带有显式
 * `// FTS-WAIVER: <reason>` 注释。
 *
 * 存量脚本豁免仅限真实 scripts/ 目录中的 LEGACY_WAIVERS（逐文件写明理由）；
 * 任何新增脚本或 --dir 影子目录里的文件都不享受存量豁免，必须自带注册或行内 waiver。
 * 只读，零运行时依赖；目录不存在或不可读时 fail-closed（exit 2）。
 *
 * 用法：node scripts/check-scripts-fts.mjs [--dir <dir>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_SCRIPTS_DIR = path.join(ROOT, "scripts");

/**
 * 存量脚本白名单（#65：不能改这些存量脚本，只能由本判定器逐文件登记理由）。
 * 理由逐条对应 src/lib/fts.ts 的三个触发器：
 *   posts_fts_ai (INSERT) 与 posts_fts_au (AFTER UPDATE OF title, content, platform) 调 cjk_tokens；
 *   posts_fts_ad (DELETE) 只 DELETE FROM posts_fts，不调 cjk_tokens。
 */
const LEGACY_WAIVERS = {
  "backfill-expiry.mjs":
    "UPDATE posts 仅改 expires_at/expiry_confidence，不触 posts_fts_au (AFTER UPDATE OF title, content, platform)",
  "backfill-price-flag.mjs":
    "UPDATE posts 仅改 price_flag，不触 posts_fts_au (AFTER UPDATE OF title, content, platform)",
  "score-post-validity.mjs":
    "UPDATE posts 仅改 invalid_score/invalid_reason/invalid_checked_at，不触 posts_fts_au",
  "dedupe-cjx8.mjs": "DELETE FROM posts 仅走 posts_fts_ad（只删 posts_fts 行，不调用 cjk_tokens）",
  "prune-noimage-posts.mjs": "DELETE FROM posts 仅走 posts_fts_ad，不调用 cjk_tokens",
  "weibo-post-backfill.mjs":
    "INSERT INTO posts 只在 --self-test 的 :memory: 夹具里，生产路径不写 posts",
  "weibo-shop-backfill.mjs":
    "INSERT INTO posts 只在 --self-test 的 :memory: 夹具里，生产路径不写 posts",
};

/** 字符串感知的注释剔除：保留换行与字符串字面量，注释内容替换为空格。 */
export function stripComments(src) {
  let out = "";
  let state = null; // null | "'" | '"' | "`" | "//" | "/*"
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (state === "'" || state === '"' || state === "`") {
      if (c === "\\") {
        out += c + (n ?? "");
        i += 1;
        continue;
      }
      if (c === state) state = null;
      out += c;
      continue;
    }
    if (state === "//") {
      if (c === "\n") {
        state = null;
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "/*") {
      if (c === "*" && n === "/") {
        state = null;
        out += "  ";
        i += 1;
      } else if (c === "\n") {
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    if (c === "/" && n === "/") {
      state = "//";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "/*";
      out += "  ";
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") state = c;
    out += c;
  }
  return out;
}

/** 抽取代码里的字符串/模板字面量内容（跳过注释）。 */
export function stringLiterals(code) {
  const out = [];
  let i = 0;
  while (i < code.length) {
    const quote = code[i];
    if (quote !== "'" && quote !== '"' && quote !== "`") {
      i += 1;
      continue;
    }
    let j = i + 1;
    let body = "";
    while (j < code.length) {
      const c = code[j];
      if (c === "\\") {
        body += c + (code[j + 1] ?? "");
        j += 2;
        continue;
      }
      if (c === quote) break;
      body += c;
      j += 1;
    }
    out.push(body);
    i = j + 1;
  }
  return out;
}

const BETTER_SQLITE3_IMPORT =
  /\bfrom\s*["']better-sqlite3["']|\b(?:import|require)\s*\(\s*["']better-sqlite3["']|\bimport\s+["']better-sqlite3["']/;
const POSTS_WRITE_SQL =
  /^(?:UPDATE(?:\s+OR\s+[A-Z]+)?\s+posts\b|INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO\s+posts\b|DELETE\s+FROM\s+posts\b)/i;
const SQL_CLAUSE = /\b(?:SET|VALUES|WHERE)\b/i;
const FTS_REGISTER = /\bregisterFtsFunctions\b|\bSqlJsCompat\b/;
const WAIVER_RE = /\/\/\s*FTS-WAIVER:\s*\S+/;

/** 纯函数：判定 dir 下所有 .mjs 是否满足 FTS 注册契约。 */
export function checkScriptsFts(dir = REAL_SCRIPTS_DIR, { allowLegacy = true } = {}) {
  const absDir = path.resolve(dir);
  const base = {
    ok: false,
    error: null,
    dir: absDir,
    scanned: 0,
    matched: [],
    violations: [],
    waivers: [],
  };
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    return { ...base, error: `无法读取脚本目录 ${absDir}：${err.message}` };
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith(".mjs"))
    .map((e) => e.name)
    .sort();
  base.scanned = files.length;
  const useLegacy = allowLegacy && absDir === REAL_SCRIPTS_DIR;

  for (const name of files) {
    let src;
    try {
      src = fs.readFileSync(path.join(absDir, name), "utf8");
    } catch (err) {
      return { ...base, error: `无法读取 ${name}：${err.message}` };
    }
    const code = stripComments(src);
    if (!BETTER_SQLITE3_IMPORT.test(code)) continue;
    const writes = stringLiterals(code).filter((lit) => {
      const sql = lit.trim();
      return POSTS_WRITE_SQL.test(sql) && SQL_CLAUSE.test(sql);
    });
    if (!writes.length) continue;

    base.matched.push(name);
    if (FTS_REGISTER.test(src)) continue;
    const inline = WAIVER_RE.exec(src);
    if (inline) {
      base.waivers.push({ file: name, reason: "inline", note: inline[0] });
      continue;
    }
    if (useLegacy && LEGACY_WAIVERS[name]) {
      base.waivers.push({ file: name, reason: "legacy", note: LEGACY_WAIVERS[name] });
      continue;
    }
    base.violations.push({
      file: name,
      sql: writes[0].trim().slice(0, 120),
      reason:
        "import better-sqlite3 且直写 posts，但未注册 registerFtsFunctions/SqlJsCompat，" +
        "也没有 // FTS-WAIVER: <reason>；真实库 posts_fts_ai/au 触发器会抛 no such function: cjk_tokens",
    });
  }
  base.ok = base.error === null && base.violations.length === 0;
  return base;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  const dirIdx = argv.indexOf("--dir");
  const dir =
    dirIdx >= 0 && argv[dirIdx + 1] ? path.resolve(ROOT, argv[dirIdx + 1]) : REAL_SCRIPTS_DIR;
  const result = checkScriptsFts(dir);
  if (result.error) {
    console.error(`[scripts-fts] fail-closed：${result.error}`);
    if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
    process.exit(2);
  }
  if (argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[scripts-fts] 扫描 ${result.scanned} 个 .mjs，命中 posts 写库 ${result.matched.length} 个，` +
        `豁免 ${result.waivers.length} 个，违规 ${result.violations.length} 个`
    );
    for (const v of result.violations) console.log(`  ✗ ${v.file}: ${v.reason}（SQL: ${v.sql}）`);
  }
  process.exit(result.ok ? 0 : 1);
}
