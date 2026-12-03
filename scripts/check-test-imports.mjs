/**
 * 测试 → src 直连导入契约检查（node:test 的 ESM 解析守卫）。
 *
 * 背景（BUG经验录 46.x）：src/ 里的相对 import 普遍不写扩展名，靠 Next 的 bundler 解析；
 * 但 node:test 用 Node 原生 ESM 解析，无后缀的 `./xxx` 会抛 ERR_MODULE_NOT_FOUND。
 * 现有约定是「测试注册 tests/support/loader.mjs 补 .ts」或「被直连的 src 文件整条依赖链
 * 都写显式 .ts 后缀」。后者靠人工记忆，2026-12-03 的 stat-collect.ts 就因此让
 * post-facts.test.ts 在全量测试里炸掉（定向测试注册了 loader，所以没发现）。
 *
 * 本检查把约定下沉成机器规则：
 *   对每个测试文件，若它直接 import 了 ../src/**，则必须满足以下之一：
 *     a) 注册 ./support/loader.mjs；
 *     b) 从该 src 入口出发的整条「相对 import」闭包都带显式扩展名。
 *   `import type` 在运行时被 strip，不计入闭包；裸模块（node:/next/包）不解析。
 *
 * 零运行时依赖，只读；--json 输出机器可读结果供 CI 使用。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT_RE = /\.(?:[cm]?[jt]sx?|json)$/;
const LOADER_RE = /register\(\s*["']\.\/support\/loader\.mjs["']/;
/** 报告路径统一用 POSIX 分隔符，避免 Windows 下 \ 与测试期望不一致。 */
const posix = (value) => value.replace(/\\/g, "/");

/** 抽取一个源码文件里的运行时 import specifier（含多行 import 与动态 import）。 */
export function parseImports(src) {
  const out = [];
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const head = /^\s*import\s+(type\s+)?/.exec(line);
    if (!head) {
      i++;
      continue;
    }
    const isType = Boolean(head[1]);
    const bare = /^\s*import\s+(?:type\s+)?["']([^"']+)["']/.exec(line);
    if (bare) {
      out.push({ spec: bare[1], isType });
      i++;
      continue;
    }
    let buf = line;
    let j = i;
    while (j < lines.length - 1 && !/;\s*$/.test(buf) && !/from\s+["'][^"']+["']/.test(buf)) {
      j++;
      buf += "\n" + lines[j];
    }
    const from = /from\s+["']([^"']+)["']/.exec(buf);
    if (from) out.push({ spec: from[1], isType });
    i = j + 1;
  }
  for (const m of src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    out.push({ spec: m[1], isType: false });
  }
  return out;
}

function resolveModule(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  if (EXT_RE.test(base)) return existsSync(base) ? base : null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.js`, join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 从入口 src 文件出发，找整条相对 import 闭包里所有无后缀 specifier。 */
export function findExtensionless(root, entry, seen = new Set()) {
  if (seen.has(entry)) return [];
  seen.add(entry);
  const problems = [];
  let src;
  try {
    src = readFileSync(entry, "utf8");
  } catch {
    return problems;
  }
  for (const { spec, isType } of parseImports(src)) {
    if (isType || !spec.startsWith(".")) continue;
    if (!EXT_RE.test(spec)) problems.push({ file: posix(relative(root, entry)), spec });
    const target = resolveModule(entry, spec);
    if (target && target.startsWith(join(root, "src"))) {
      problems.push(...findExtensionless(root, target, seen));
    }
  }
  return problems;
}

export function checkImportContract(root = ROOT) {
  const testsDir = join(root, "tests");
  const files = readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => join(testsDir, name));
  const violations = [];
  let checkedTests = 0;
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const direct = parseImports(src).filter(
      (imp) => !imp.isType && /(?:^|\/)src\//.test(imp.spec) && EXT_RE.test(imp.spec)
    );
    if (!direct.length) continue;
    checkedTests++;
    if (LOADER_RE.test(src)) continue;
    for (const imp of direct) {
      const entry = resolveModule(file, imp.spec);
      if (!entry) continue;
      const problems = findExtensionless(root, entry);
      if (problems.length) {
        violations.push({
          test: posix(relative(root, file)),
          entry: imp.spec,
          problems: problems.slice(0, 5),
        });
      }
    }
  }
  return { ok: violations.length === 0, checkedTests, totalTests: files.length, violations };
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = checkImportContract();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `测试导入契约：直连 src 的测试 ${result.checkedTests}/${result.totalTests}，` +
        `违规 ${result.violations.length}`
    );
    for (const v of result.violations) {
      console.log(`  ${v.test} → ${v.entry}`);
      for (const p of v.problems) console.log(`    ${p.file}: ${p.spec}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
