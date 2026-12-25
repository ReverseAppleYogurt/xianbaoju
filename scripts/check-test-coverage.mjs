#!/usr/bin/env node
/**
 * 测试覆盖闭包护栏：杜绝「孤儿测试文件永不执行」复发。
 *
 * 判据：从 package.json 的 pretest / test / test:contract / test:coverage
 * 四个测试脚本里抽取 `tests/...test.ts` 入口，沿相对 import / side-effect
 * import / dynamic import() / require / export-from 求传递闭包（可解析
 * .ts/.tsx/.mjs/.js 及 index.ts/index.mjs/index.js）；tests/**\/*.test.ts
 * 下每个文件都必须出现在该闭包内，否则判 FAIL（列出全部不可达文件）。
 *
 * 只读，零运行时依赖；缺 package.json 或 tests 目录时 fail-closed（exit 2）。
 * --json 输出机器可读结果供 CI 使用。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT_KEYS = ["pretest", "test", "test:contract", "test:coverage"];
const ENTRY_RE = /tests\/[^\s"'\\;|&<>]+\.test\.ts/g;
const EXT_RE = /\.(?:[cm]?[jt]sx?|json)$/;
const posix = (value) => value.replace(/\\/g, "/");

/** 剔除 JS/TS 注释（字符串感知，保留换行），避免注释里的代码片段被当成真实 import。 */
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

/** 抽取源码中的相对模块 specifier（静态/from/side-effect/动态 import/require）。 */
export function parseSpecifiers(src) {
  const code = stripComments(src);
  const specs = new Set();
  // side-effect import: import "./foo.test.ts"
  for (const m of code.matchAll(/\bimport\s*(type\s*)?["']([^"']+)["']/g)) {
    if (!m[1]) specs.add(m[2]);
  }
  // import ... from / export ... from（含多行；跳过编译期擦除的 import type / export type）
  for (const m of code.matchAll(
    /\b(?:import|export)\s+(?!type\s)(?:[^"';]*?\bfrom\s*)["']([^"']+)["']/g
  )) {
    specs.add(m[1]);
  }
  // dynamic import() 与 require()
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specs.add(m[1]);
  }
  return [...specs];
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveModule(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  if (EXT_RE.test(base)) return isFile(base) ? base : null;
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    join(base, "index.ts"),
    join(base, "index.mjs"),
    join(base, "index.js"),
  ]) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** 递归收集 tests/**\/*.test.ts，统一返回相对 root 的 POSIX 路径。 */
function collectTestFiles(absRoot, testsDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        found.push(posix(relative(absRoot, full)));
      }
    }
  };
  walk(testsDir);
  return found.sort();
}

/** 从四个测试脚本字符串中提取 tests/...test.ts 入口。 */
export function extractScriptEntries(scripts) {
  const out = new Set();
  for (const key of SCRIPT_KEYS) {
    const value = scripts?.[key];
    if (typeof value !== "string") continue;
    for (const m of value.matchAll(ENTRY_RE)) out.add(posix(m[0]));
  }
  return [...out].sort();
}

/**
 * 纯函数：判定 root 下所有测试文件是否都能从测试脚本入口的 import 闭包到达。
 * 返回 { ok, error, reason, ... }；error 非 null 表示 fail-closed（缺输入）。
 */
export function checkTestCoverage(root = ROOT) {
  const absRoot = resolve(root);
  const pkgPath = join(absRoot, "package.json");
  const testsDir = join(absRoot, "tests");
  const base = {
    ok: false,
    root: posix(absRoot),
    scripts: [...SCRIPT_KEYS],
    entries: [],
    totalTests: 0,
    reachableTests: 0,
    reachable: [],
    unreachable: [],
    visitedFiles: 0,
  };

  if (!isFile(pkgPath)) {
    return { ...base, error: "missing-package.json", reason: `缺少 package.json：${pkgPath}` };
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    return {
      ...base,
      error: "invalid-package.json",
      reason: `package.json 解析失败：${err.message}`,
    };
  }
  if (!existsSync(testsDir) || !statSync(testsDir).isDirectory()) {
    return { ...base, error: "missing-tests-dir", reason: `缺少 tests 目录：${testsDir}` };
  }

  const allTests = collectTestFiles(absRoot, testsDir);
  const testSet = new Set(allTests);
  const entries = extractScriptEntries(pkg.scripts);
  const visited = new Set();
  const queue = [];
  const enqueue = (abs) => {
    if (isFile(abs) && !visited.has(abs)) {
      visited.add(abs);
      queue.push(abs);
    }
  };
  for (const entry of entries) enqueue(resolve(absRoot, entry));

  for (let i = 0; i < queue.length; i += 1) {
    const file = queue[i];
    let src;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of parseSpecifiers(src)) {
      const target = resolveModule(file, spec);
      if (target) enqueue(target);
    }
  }

  const reachable = [...visited]
    .map((f) => posix(relative(absRoot, f)))
    .filter((rel) => testSet.has(rel))
    .sort();
  const reachableSet = new Set(reachable);
  const unreachable = allTests.filter((rel) => !reachableSet.has(rel));
  return {
    ...base,
    ok: unreachable.length === 0 && allTests.length > 0,
    error: null,
    reason: null,
    entries,
    totalTests: allTests.length,
    reachableTests: reachable.length,
    reachable,
    unreachable,
    visitedFiles: visited.size,
  };
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = checkTestCoverage();
  if (result.error) {
    console.error(`测试覆盖闭包 fail-closed：${result.reason}`);
    if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
    process.exit(2);
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `测试覆盖闭包：可达 ${result.reachableTests}/${result.totalTests}，` +
        `不可达 ${result.unreachable.length}，入口 ${result.entries.length}，遍历文件 ${result.visitedFiles}`
    );
    if (result.unreachable.length) {
      console.log("不可达测试文件（未从 package.json 测试脚本的 import 闭包到达）：");
      for (const file of result.unreachable) console.log(`  - ${file}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
