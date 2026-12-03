/**
 * 测试导入契约守卫的负测：证明 check-test-imports.mjs 真能抓住
 * 「测试直连 src 但依赖链有无后缀 import 且未注册 loader」这一类错误，
 * 而不是永远返回绿的摆设。正例检查当前仓库本身。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkImportContract,
  findExtensionless,
  parseImports,
} from "../scripts/check-test-imports.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-import-contract-"));
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return dir;
}

test("parseImports：多行 import 与动态 import 都能抽出 specifier，import type 被标记", () => {
  const src = [
    "import { a,",
    '  b } from "./multi.ts";',
    'import type { C } from "./type-only.ts";',
    'import "./side-effect.ts";',
    'const lazy = await import("./lazy.ts");',
  ].join("\n");
  const result = parseImports(src);
  assert.deepEqual(
    result.map((item) => [item.spec, item.isType]),
    [
      ["./multi.ts", false],
      ["./type-only.ts", true],
      ["./side-effect.ts", false],
      ["./lazy.ts", false],
    ]
  );
});

test("findExtensionless：沿依赖链递归找无后缀 import，import type 不算运行时依赖", () => {
  const dir = fixture({
    "src/entry.ts": 'import { a } from "./dep";\nimport type { T } from "./types";\nexport { a };',
    "src/dep.ts": 'import { b } from "./deep.ts";\nexport const a = b;',
    "src/deep.ts": "export const b = 1;",
    "src/types.ts": "export type T = number;",
  });
  const problems = findExtensionless(dir, path.join(dir, "src/entry.ts"));
  assert.deepEqual(problems, [{ file: "src/entry.ts", spec: "./dep" }]);
});

test("负测：直连 src 且未注册 loader、依赖链含无后缀 import 必须判违规", () => {
  const dir = fixture({
    "tests/fake.test.ts": 'import { a } from "../src/entry.ts";\nconsole.log(a);',
    "src/entry.ts": 'import { b } from "./dep";\nexport const a = b;',
    "src/dep.ts": "export const b = 1;",
  });
  const result = checkImportContract(dir);
  assert.equal(result.ok, false, "这类源码在 node:test 下会抛 ERR_MODULE_NOT_FOUND");
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].test, "tests/fake.test.ts");
  assert.deepEqual(result.violations[0].problems, [{ file: "src/entry.ts", spec: "./dep" }]);
});

test("正测：注册 loader 后同一份源码必须放行", () => {
  const dir = fixture({
    "tests/fake.test.ts": [
      'import { register } from "node:module";',
      'register("./support/loader.mjs", import.meta.url);',
      'import { a } from "../src/entry.ts";',
      "console.log(a);",
    ].join("\n"),
    "tests/support/loader.mjs": "export async function resolve() {}",
    "src/entry.ts": 'import { b } from "./dep";\nexport const a = b;',
    "src/dep.ts": "export const b = 1;",
  });
  assert.equal(checkImportContract(dir).ok, true);
});

test("正测：整条依赖链写显式 .ts 后缀时无需 loader", () => {
  const dir = fixture({
    "tests/fake.test.ts": 'import { a } from "../src/entry.ts";\nconsole.log(a);',
    "src/entry.ts": 'import { b } from "./dep.ts";\nexport const a = b;',
    "src/dep.ts": "export const b = 1;",
  });
  assert.equal(checkImportContract(dir).ok, true);
});

test("真实仓库：所有直连 src 的测试都必须满足契约", () => {
  const result = checkImportContract(ROOT);
  assert.ok(result.checkedTests > 0, "检查器必须真的扫到直连 src 的测试");
  assert.deepEqual(result.violations, []);
});

/** 抽出 recordStat(...) 调用：括号配对 + 忽略字符串/注释里的括号与逗号。 */
function findRecordStatCalls(src: string): Array<{ offset: number; args: string }> {
  const out: Array<{ offset: number; args: string }> = [];
  const re = /\brecordStat\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src))) {
    // 排除函数定义 `function recordStat(` 与 import 里的 `recordStat` 引用
    const before = src.slice(Math.max(0, match.index - 24), match.index);
    if (/function\s*$/.test(before)) continue;
    let depth = 1;
    let quote = "";
    let i = re.lastIndex;
    for (; i < src.length && depth > 0; i++) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    if (depth === 0) out.push({ offset: match.index, args: src.slice(re.lastIndex, i - 1) });
  }
  return out;
}

/** 顶层逗号分隔的参数个数（对象字面量/JSON/模板串内部的逗号不算）。 */
function topLevelArgCount(args: string): number {
  let depth = 0;
  let quote = "";
  let count = args.trim() ? 1 : 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) count++;
  }
  return count;
}

test("调用点契约：所有 recordStat(...) 都必须传完整 IP 作为第二参数", () => {
  // 负测：漏传第二参数必须被抓（否则 isExcludedStatIp 收到空串，静默绕过排除）。
  const bad = findRecordStatCalls('void recordStat({ kind: "click", source: "x" });');
  assert.equal(bad.length, 1);
  assert.equal(topLevelArgCount(bad[0].args), 1, "漏传 IP 的调用必须只识别出 1 个参数");
  const good = findRecordStatCalls('void recordStat({ kind: "click" }, meta?.ip);');
  assert.equal(topLevelArgCount(good[0].args), 2, "正确调用必须识别出 2 个参数");

  // 正测：扫描 src/ 下所有 .ts/.tsx，逐一断言第二参数存在。
  const missing: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        const src = fs.readFileSync(full, "utf8");
        for (const call of findRecordStatCalls(src)) {
          if (topLevelArgCount(call.args) < 2) {
            missing.push(
              `${path.relative(ROOT, full)}:${src.slice(0, call.offset).split("\n").length}`
            );
          }
        }
      }
    }
  };
  walk(path.join(ROOT, "src"));
  assert.deepEqual(missing, [], "新增 recordStat 调用点漏传 IP 会让来源排除静默失效");
});
