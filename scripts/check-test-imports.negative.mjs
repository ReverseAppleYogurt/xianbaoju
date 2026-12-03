/**
 * check-test-imports.mjs 的负测（scripts/check-guards.mjs 元巡检要求）。
 * 每个用例构造一个影子仓库，断言检查器的判定与预期一致；任一不符即 exit=1。
 * 输出必须含「N/N 被正确捕获」的可核验计数，杜绝空口 PASS。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkImportContract, findExtensionless, parseImports } from "./check-test-imports.mjs";

let passed = 0;
let total = 0;
function check(name, condition) {
  total++;
  if (condition) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    console.log(`FAIL ${name}`);
  }
}

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-import-neg-"));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return dir;
}

// 1) 真实缺陷回放：stat-collect.ts 式无后缀 import 必须判违规。
{
  const dir = fixture({
    "tests/fake.test.ts": 'import { a } from "../src/entry.ts";\nconsole.log(a);',
    "src/entry.ts": 'import { b } from "./dep";\nexport const a = b;',
    "src/dep.ts": "export const b = 1;",
  });
  const r = checkImportContract(dir);
  check("无后缀依赖链未注册 loader 被抓", r.ok === false && r.violations.length === 1);
}

// 2) 注册 loader 的正例必须放行（否则检查器只会一刀切，不是真判据）。
{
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
  check("注册 loader 后放行", checkImportContract(dir).ok === true);
}

// 3) 全显式后缀的正例必须放行。
{
  const dir = fixture({
    "tests/fake.test.ts": 'import { a } from "../src/entry.ts";\nconsole.log(a);',
    "src/entry.ts": 'import { b } from "./dep.ts";\nexport const a = b;',
    "src/dep.ts": "export const b = 1;",
  });
  check("全显式 .ts 后缀放行", checkImportContract(dir).ok === true);
}

// 4) import type 被 strip，不算运行时依赖；有类型专用的无后缀 import 不应误报。
{
  const dir = fixture({
    "tests/fake.test.ts": 'import { a } from "../src/entry.ts";\nconsole.log(a);',
    "src/entry.ts": 'import type { T } from "./types";\nexport const a: number = 1;',
    "src/types.ts": "export type T = number;",
  });
  check("import type 不算运行时依赖", checkImportContract(dir).ok === true);
}

// 5) 解析器必须抓多行与动态 import，不能只看单行。
{
  const imports = parseImports(
    ["import { a,", '  b } from "./multi.ts";', 'const lazy = await import("./lazy.ts");'].join(
      "\n"
    )
  );
  check(
    "多行/动态 import 可解析",
    imports.map((item) => item.spec).join(",") === "./multi.ts,./lazy.ts"
  );
}

// 6) 递归必须沿依赖链深入，不能只看入口文件。
{
  const dir = fixture({
    "src/entry.ts": 'import { b } from "./dep.ts";\nexport { b };',
    "src/dep.ts": 'import { c } from "./deep";\nexport const b = c;',
    "src/deep.ts": "export const c = 1;",
  });
  const problems = findExtensionless(dir, path.join(dir, "src/entry.ts"));
  check(
    "递归到二级依赖",
    problems.some((p) => p.spec === "./deep")
  );
}

console.log(`结果: ${passed}/${total} 被正确捕获`);
process.exit(passed === total ? 0 : 1);
