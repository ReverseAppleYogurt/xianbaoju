#!/usr/bin/env node
/**
 * 约束扫描器 —— 把 constraints.json 里的禁区变成可执行检查。
 *
 * 设计原则（对应核心铁律 1）：最短路径必须是正确路径。
 * - 只认 constraints.json，脚本里不硬编码任何业务规则，避免「规则两处维护必然漂移」。
 * - 扫代码前先去掉注释，否则文档里写「不要用 db.export()」反而会触发违规。
 * - block 违规 → 退出码 1；warn 只提示；manual 规则无法自动判定，只打印清单，
 *   要求在交付证据包里逐条声明。
 *
 * 用法：
 *   node scripts/check-constraints.mjs
 *   node scripts/check-constraints.mjs --json
 *   node scripts/check-constraints.mjs --out artifacts/constraints.json
 *   node scripts/check-constraints.mjs --base <sha>   # 信任根基线比对（ci-suggestions #31）
 */
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = join(ROOT, "constraints.json");

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(ROOT, argv[outIdx + 1]) : null;
const baseIdx = argv.indexOf("--base");
const baseEq = argv.find((a) => a.startsWith("--base="));
const argBase = baseEq ? baseEq.slice("--base=".length) : baseIdx >= 0 ? argv[baseIdx + 1] : "";
// 空字符串不能盖掉显式 --base：CI expression 在无基线场景会注入空串。
const DIFF_BASE_SHA = (process.env.DIFF_BASE_SHA || "").trim() || argBase || "";

const ZERO = /^0{40}$/;
const GIT = process.env.GIT_BIN || "git";
function git(args) {
  return execFileSync(GIT, ["-C", ROOT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}
/** 与 check-diff-scope.mjs 同源：解析可用的比较基线；失败 fail-closed。 */
function resolveBase() {
  if (!DIFF_BASE_SHA) return null;
  let base = DIFF_BASE_SHA.trim();
  if (ZERO.test(base)) {
    try {
      base = git(["rev-list", "--max-parents=0", "HEAD"]).trim().split(/\r?\n/)[0] ?? "";
    } catch {
      base = "";
    }
  }
  if (!base || ZERO.test(base)) throw new Error("无法解析基线 SHA（全 0 且无根提交）");
  let head;
  let baseSha;
  try {
    head = git(["rev-parse", "HEAD"]).trim();
    // 基线可能是字面 ref（HEAD / HEAD~1 / 分支名），先解析成 commit SHA 再比，
    // 否则 `--base HEAD` 的字符串与真实 SHA 永不相等，fail-closed 形同虚设。
    baseSha = git(["rev-parse", `${base}^{commit}`]).trim();
  } catch {
    throw new Error("无法解析 HEAD 或基线 ref 为 commit SHA");
  }
  if (head === baseSha) throw new Error("base == HEAD，无法用 head 自比自（fail-closed）");
  return baseSha;
}
function loadBaseConfig(base) {
  try {
    return JSON.parse(git(["show", `${base}:constraints.json`]));
  } catch (err) {
    throw new Error(`无法读取基线 constraints.json (${base}): ${err.message}`);
  }
}
/**
 * 测试列表是信任根：基线没有 package.json 时跳过（老仓库/影子夹具兼容）。
 * 2027-01-01（A4/#69⑤）：同时读取 scripts.test 与 scripts.pretest，两者都是
 * 信任根（pretest 漏检会绕过 #62 基线检查，且覆盖清单依赖 pretest）。
 */
function loadBaseTestScripts(base) {
  try {
    const pkg = JSON.parse(git(["show", `${base}:package.json`]));
    return {
      test: typeof pkg.scripts?.test === "string" ? pkg.scripts.test : null,
      pretest: typeof pkg.scripts?.pretest === "string" ? pkg.scripts.pretest : null,
    };
  } catch {
    return { test: null, pretest: null };
  }
}
/** 递归按 key 排序后再序列化：replacer 数组只对顶层有效，对象数组会被退化成 [{},{}]。 */
function canonical(value) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = norm(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}
/** 信任根基线检查：rules 全等、writeAllow 未新增、forbidden 未削弱、mustExist 未删。 */
function trustRootViolations(baseCfg, baseTestScripts) {
  const cur = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const errs = [];
  const baseTestsByField = baseTestScripts ?? {};
  if (baseTestsByField.test !== null || baseTestsByField.pretest !== null) {
    let currentScripts = null;
    try {
      currentScripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts ?? null;
    } catch {
      currentScripts = null;
    }
    // 2026-12-31（#62，人类批准 trustRootApprovals）：scripts.test 改为「只禁删减、允许新增」；
    // 2027-01-01（A4/#69⑤）：scripts.pretest 同样按「只禁删减、允许新增」比对，
    // 两字段各自与自身基线比对，互不混算，避免跨字段同名测试重复或误报。
    for (const field of ["test", "pretest"]) {
      const baseScript = baseTestsByField[field];
      if (typeof baseScript !== "string") continue;
      const currentScript = currentScripts?.[field];
      const baseTests = baseScript.match(/tests\/[\w.@/-]*\.test\.ts/g) ?? [];
      const currentTests =
        typeof currentScript === "string"
          ? (currentScript.match(/tests\/[\w.@/-]*\.test\.ts/g) ?? [])
          : [];
      const removed = baseTests.filter((t) => !currentTests.includes(t));
      if (removed.length > 0)
        errs.push(`package.json scripts.${field} 测试列表被删减：${removed.join(", ")}`);
    }
  }
  const baseRules = baseCfg.rules ?? [];
  const curRules = cur.rules ?? [];
  if (canonical(baseRules) !== canonical(curRules))
    errs.push("rules 数组与基线不一致（rules 只能人类改）");
  // 扫描范围也是信任根：放宽 include / 扩大 exclude / 删 .mjs 扩展名会让 rules 形同虚设。
  if (canonical(baseCfg.scan ?? null) !== canonical(cur.scan ?? null))
    errs.push("scan 扫描范围与基线不一致（不得通过缩小扫描面绕过 rules）");
  const bs = baseCfg.agentPathScope;
  const cs = cur.agentPathScope;
  // 整段删除不能靠 ?? {} 蒙混：当前缺失但基线存在 => 直接判违规。
  if (bs && !cs) errs.push("agentPathScope 整段被删除（禁读/白名单不得移除）");
  const bso = bs ?? {};
  const cso = cs ?? {};
  if (canonical(bso.forbidden) !== canonical(cso.forbidden))
    errs.push("agentPathScope.forbidden 与基线不一致（禁读不得削弱）");
  if (canonical(bso.mustExist) !== canonical(cso.mustExist))
    errs.push("agentPathScope.mustExist 与基线不一致");
  const baseWrite = new Set(bso.writeAllow ?? []);
  for (const p of cso.writeAllow ?? []) {
    if (!baseWrite.has(p)) errs.push(`writeAllow 新增路径：${p}`);
  }
  return errs;
}

const SEVERITIES = new Set(["block", "warn", "manual"]);

function toPosix(p) {
  return p.split("\\").join("/");
}

function loadConfig() {
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    console.error(`无法读取 constraints.json：${CONFIG_PATH}`);
    process.exit(2);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`constraints.json 不是合法 JSON：${err.message}`);
    process.exit(2);
  }
}

/** 精简 glob：支持 **、*、{a,b}，足以覆盖本项目所有规则。 */
function globToRegExp(glob) {
  let re = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      const parts = glob.slice(i + 1, end).split(",");
      re += `(?:${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
      i = end;
    } else if ("\\^$+?.()|[]{}".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`${re}$`);
}

/**
 * 去除 JS/TS 注释，但保留换行，保证行号不偏移。
 * 字符串与模板串内部原样保留 —— 因此字符串里的 `https://` 不会被误判成注释。
 */
function stripComments(src) {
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
      }
      continue;
    }
    if (state === "/*") {
      if (c === "*" && n === "/") {
        state = null;
        i += 1;
      } else if (c === "\n") {
        out += c;
      }
      continue;
    }

    if (c === "/" && n === "/") {
      state = "//";
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "/*";
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      state = c;
      out += c;
      continue;
    }
    out += c;
  }
  return out;
}

function collectFiles(config) {
  const excludes = new Set(config.scan?.exclude ?? []);
  const extensions = config.scan?.extensions ?? [".ts", ".tsx", ".mjs", ".js"];
  const acc = [];

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (excludes.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (extensions.some((ext) => name.endsWith(ext))) acc.push(full);
    }
  }

  for (const dir of config.scan?.include ?? []) walk(join(ROOT, dir));
  return acc;
}

/**
 * 图床白名单的单一来源是 src/lib/image-hosts.ts —— 这里解析而不是复制一份，
 * 否则两处清单必然漂移（复制清单本身就是被禁止的那个"捷径"）。
 * 解析失败时返回空数组：规则会退化成"全部拦截"，宁可误报也不放过。
 */
function loadImageHosts() {
  try {
    const src = readFileSync(join(ROOT, "src", "lib", "image-hosts.ts"), "utf8");
    const block = /IMAGE_HOSTS[^=]*=\s*\[([\s\S]*?)\]/.exec(src);
    if (!block) return [];
    return [...block[1].matchAll(/["']([a-z0-9.-]+)["']/gi)].map((m) => m[1].toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Agent 读取范围（agentPathScope）的自校验。
 *
 * 这段不是「安全边界」，是上下文预算边界：规范要求「最小爆炸半径」，不授予全仓库读取。
 * 声明式配置最容易变成空话，所以这里只校验两件可验证的事：
 *   1. mustExist 里列的地图文件必须真实存在且非 0 字节（0 字节 = 写盘失败或幽灵文件），
 *      地图缺失即拒绝开工。
 *   2. forbidden 必须覆盖固定的敏感前缀；少了哪条就说明边界被悄悄削弱。
 * 未声明该段时只 warning 不阻断：负测与影子仓库用最小配置，不能因为缺段就假红。
 */
const AGENT_SCOPE_RULE_ID = "agent-path-scope";
const REQUIRED_FORBIDDEN_PREFIXES = [".env", "data", "artifacts", "node_modules"];

function existsNonEmpty(absPath) {
  try {
    const st = statSync(absPath);
    return st.isDirectory() ? true : st.size > 0;
  } catch {
    return false;
  }
}

/** glob 只取第一个通配符之前的目录前缀，够判断「地图声称的路径是否存在」。 */
function globPrefix(glob) {
  const idx = glob.search(/[*?[{]/);
  return idx < 0 ? glob : glob.slice(0, idx).replace(/\/+$/, "");
}

function checkAgentPathScope(config) {
  const scope = config.agentPathScope;
  const violations = [];
  const warnings = [];
  const missing = [];
  const weak = [];

  if (!scope || typeof scope !== "object") {
    warnings.push(
      "未声明 agentPathScope：Agent 读取范围没有边界，建议按 docs/features/README.md 的约定补段"
    );
    return { present: false, violations, warnings, missing, weak, counts: {} };
  }

  const mustExist = Array.isArray(scope.mustExist) ? scope.mustExist : [];
  const forbidden = Array.isArray(scope.forbidden) ? scope.forbidden : [];
  const recommended = Array.isArray(scope.recommended) ? scope.recommended : [];

  for (const rel of mustExist) {
    if (existsNonEmpty(join(ROOT, rel))) continue;
    missing.push(rel);
    violations.push({
      ruleId: AGENT_SCOPE_RULE_ID,
      severity: "block",
      title: "地图文件缺失或为 0 字节",
      instead:
        "补齐该文件后重新扫描；地图缺失时不得开工（Feature Map 约定见 docs/features/README.md）",
      file: rel,
      line: 0,
      snippet: `agentPathScope.mustExist 声明了 ${rel}，但文件不存在或为空`,
    });
  }

  for (const prefix of REQUIRED_FORBIDDEN_PREFIXES) {
    const covered = forbidden.some((item) => {
      const value = String(item).replace(/^\.\//, "");
      return value === prefix || value.startsWith(prefix);
    });
    if (covered) continue;
    weak.push(prefix);
    violations.push({
      ruleId: AGENT_SCOPE_RULE_ID,
      severity: "block",
      title: "禁读范围被削弱",
      instead: `在 agentPathScope.forbidden 里恢复 ${prefix} 相关的 glob（例如 ${prefix}/**）`,
      file: "constraints.json",
      line: 0,
      snippet: `forbidden 未覆盖 ${prefix}`,
    });
  }

  for (const rel of recommended) {
    const prefix = globPrefix(rel);
    if (!prefix || existsNonEmpty(join(ROOT, prefix))) continue;
    missing.push(rel);
    violations.push({
      ruleId: AGENT_SCOPE_RULE_ID,
      severity: "block",
      title: "推荐读取路径不存在（地图漂移）",
      instead: "删除失效路径或补上对应文件；不要留一条指向已删目录的读取清单",
      file: rel,
      line: 0,
      snippet: `agentPathScope.recommended 里的 ${rel} 不存在`,
    });
  }

  return {
    present: true,
    violations,
    warnings,
    missing,
    weak,
    counts: {
      recommended: recommended.length,
      forbidden: forbidden.length,
      mustExist: mustExist.length,
    },
  };
}

function validateRules(config) {
  const problems = [];
  const seen = new Set();
  for (const rule of config.rules ?? []) {
    if (!rule.id) problems.push("存在缺少 id 的规则");
    if (seen.has(rule.id)) problems.push(`规则 id 重复：${rule.id}`);
    seen.add(rule.id);
    if (!SEVERITIES.has(rule.severity))
      problems.push(`规则 ${rule.id} 的 severity 非法：${rule.severity}`);
    if (rule.severity !== "manual" && !rule.pattern) problems.push(`规则 ${rule.id} 缺 pattern`);
    if (rule.pattern) {
      try {
        new RegExp(rule.pattern, rule.flags ?? "");
      } catch (err) {
        problems.push(`规则 ${rule.id} 的 pattern 不是合法正则：${err.message}`);
      }
    }
    if (rule.useImageHosts && !rule.pattern)
      problems.push(`规则 ${rule.id} 声明 useImageHosts 但没有 pattern`);
  }
  return problems;
}

function main() {
  const config = loadConfig();
  const configProblems = validateRules(config);
  if (configProblems.length > 0) {
    console.error("constraints.json 自身不合法：");
    for (const p of configProblems) console.error(`  - ${p}`);
    process.exit(2);
  }

  let trustRoot = { enabled: false, base: null, violations: [] };
  if (DIFF_BASE_SHA) {
    try {
      const base = resolveBase();
      if (base) {
        trustRoot = {
          enabled: true,
          base,
          violations: trustRootViolations(loadBaseConfig(base), loadBaseTestScripts(base)),
        };
      }
    } catch (err) {
      console.error(`信任根基线检查失败（fail-closed）：${err.message}`);
      process.exit(2);
    }
  }

  const stage = config.trustLadder?.stage ?? "?";
  const stageName = config.trustLadder?.stageName ?? "未评定";
  const files = collectFiles(config);
  const relFiles = files.map((f) => toPosix(relative(ROOT, f)));

  const scanRules = (config.rules ?? []).filter((r) => r.severity !== "manual");
  const manualRules = (config.rules ?? []).filter((r) => r.severity === "manual");

  const imageHosts = loadImageHosts();
  const violations = [];
  for (const rule of scanRules) {
    const fileGlobs = (rule.files?.length ? rule.files : ["**/*"]).map(globToRegExp);
    const allowGlobs = (rule.allowFiles ?? []).map(globToRegExp);
    const re = new RegExp(rule.pattern, rule.flags ?? "");

    for (let idx = 0; idx < files.length; idx += 1) {
      const rel = relFiles[idx];
      if (!fileGlobs.some((g) => g.test(rel))) continue;
      if (allowGlobs.some((g) => g.test(rel))) continue;

      const source = stripComments(readFileSync(files[idx], "utf8"));
      const lines = source.split(/\r?\n/);
      for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
        const line = lines[lineNo];
        if (!re.test(line)) continue;
        if (rule.useImageHosts) {
          const hosts = [...line.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) =>
            m[1].toLowerCase()
          );
          const registered =
            hosts.length > 0 &&
            hosts.every((h) =>
              imageHosts.some((allowed) => h === allowed || h.endsWith(`.${allowed}`))
            );
          if (registered) continue;
        }
        violations.push({
          ruleId: rule.id,
          severity: rule.severity,
          title: rule.title,
          instead: rule.instead,
          file: rel,
          line: lineNo + 1,
          snippet: lines[lineNo].trim().slice(0, 160),
        });
      }
    }
  }

  const scope = checkAgentPathScope(config);
  violations.push(...scope.violations);
  for (const warning of scope.warnings) console.warn(`! [warn] ${warning}`);

  for (const msg of trustRoot.violations) {
    violations.push({
      ruleId: "TRUST_ROOT_BASELINE",
      severity: "block",
      title: msg,
      file: "constraints.json",
      line: 1,
      snippet: "",
      instead: "恢复基线的 rules / agentPathScope，改动 rules 需人类批准",
    });
  }
  const blocks = violations.filter((v) => v.severity === "block");
  const warns = violations.filter((v) => v.severity === "warn");
  const ok = blocks.length === 0;

  const result = {
    generatedAt: new Date().toISOString(),
    stage: `${stage} ${stageName}`,
    config: "constraints.json",
    trustRoot,
    scannedFiles: relFiles.length,
    rules: {
      block: scanRules.filter((r) => r.severity === "block").length,
      warn: scanRules.filter((r) => r.severity === "warn").length,
      manual: manualRules.length,
    },
    agentPathScope: {
      present: scope.present,
      counts: scope.counts,
      missing: scope.missing,
      weak: scope.weak,
      warnings: scope.warnings,
    },
    violations,
    manualRules: manualRules.map((r) => ({ id: r.id, title: r.title, instead: r.instead })),
    ok,
  };

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(ok ? 0 : 1);
  }

  console.log(`约束扫描  constraints.json  (信任阶梯 ${result.stage})`);
  console.log(
    `  规则：block ${result.rules.block} / warn ${result.rules.warn} / manual ${result.rules.manual}   扫描文件：${result.scannedFiles}   目录：${(config.scan?.include ?? []).join(", ")}`
  );
  console.log(
    scope.present
      ? `  Agent 读取范围：推荐 ${scope.counts.recommended} 条 / 禁读 ${scope.counts.forbidden} 条 / 必存在 ${scope.counts.mustExist} 条`
      : "  Agent 读取范围：未声明（仅警告）"
  );
  console.log("");

  for (const v of [...blocks, ...warns]) {
    const mark = v.severity === "block" ? "✗" : "!";
    console.log(`${mark} [${v.severity}] ${v.ruleId}  ${v.title}`);
    console.log(`    ${v.file}:${v.line}  ${v.snippet}`);
    console.log(`    改法：${v.instead}`);
    console.log("");
  }

  if (manualRules.length > 0) {
    console.log("人工规则（无法自动扫描，交付证据包里需逐条声明已遵守）：");
    for (const r of manualRules) console.log(`  - ${r.id}  ${r.title}`);
    console.log("");
  }

  if (ok) {
    console.log(`结果：PASS  （${warns.length} 条 warn，不阻塞）`);
  } else {
    console.log(`结果：FAIL  （${blocks.length} 条 block，${warns.length} 条 warn）`);
  }
  if (outPath) console.log(`证据已写入：${toPosix(relative(ROOT, outPath))}`);

  process.exit(ok ? 0 : 1);
}

main();
