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
 */
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = join(ROOT, "constraints.json");

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(ROOT, argv[outIdx + 1]) : null;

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

  const blocks = violations.filter((v) => v.severity === "block");
  const warns = violations.filter((v) => v.severity === "warn");
  const ok = blocks.length === 0;

  const result = {
    generatedAt: new Date().toISOString(),
    stage: `${stage} ${stageName}`,
    config: "constraints.json",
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
