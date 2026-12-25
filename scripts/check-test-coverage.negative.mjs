/**
 * check-test-coverage.mjs 的负测（scripts/check-guards.mjs 元巡检要求）。
 * 用 os.tmpdir() 下的影子仓库夹具逐条验证判据；通过 import.meta.url 定位被测模块，
 * 不依赖 cwd。末尾必须输出「N/N 被正确捕获」且全过才 exit 0。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, "check-test-coverage.mjs");
const { checkTestCoverage } = await import(
  new URL("./check-test-coverage.mjs", import.meta.url).href
);
// 显式切离仓库 cwd：所有判定必须只依赖 root 入参 / import.meta.url。
process.chdir(os.tmpdir());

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-coverage-neg-"));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
  }
  return dir;
}

const pkg = (scripts) => JSON.stringify({ name: "shadow", scripts });

// 1) 全可达正例：入口直接列出测试，且该测试再 import 源码。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --experimental-strip-types --test tests/a.test.ts" }),
    "tests/a.test.ts": 'import { x } from "../src/lib.ts";\nconsole.log(x);',
    "src/lib.ts": "export const x = 1;",
  });
  const r = checkTestCoverage(dir);
  check(
    "全可达正例放行",
    r.ok === true &&
      r.error === null &&
      r.totalTests === 1 &&
      r.reachableTests === 1 &&
      r.unreachable.length === 0
  );
}

// 2) 孤儿文件被抓：未进 package.json 且不在任何 import 闭包里的测试必须判 FAIL。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --test tests/a.test.ts" }),
    "tests/a.test.ts": "console.log('a');",
    "tests/orphan.test.ts": "console.log('never executed');",
  });
  const r = checkTestCoverage(dir);
  check(
    "孤儿文件被抓",
    r.ok === false &&
      r.totalTests === 2 &&
      r.reachableTests === 1 &&
      r.unreachable.join(",") === "tests/orphan.test.ts"
  );
}

// 3) side-effect import 可达：import "./side.test.ts" 必须并入闭包。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --test tests/entry.test.ts" }),
    "tests/entry.test.ts": 'import "./side.test.ts";\nconsole.log("entry");',
    "tests/side.test.ts": "console.log('side');",
  });
  const r = checkTestCoverage(dir);
  check("side-effect import 可达", r.ok === true && r.totalTests === 2 && r.reachableTests === 2);
}

// 4) 二级传递依赖可达：入口 → 非测试中间文件 → 叶子测试文件。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --test tests/entry.test.ts" }),
    "tests/entry.test.ts": 'import { v } from "./mid.ts";\nconsole.log(v);',
    "tests/mid.ts": 'export * from "./leaf.test.ts";',
    "tests/leaf.test.ts": "export const v = 1;",
  });
  const r = checkTestCoverage(dir);
  check(
    "二级传递依赖可达",
    r.ok === true &&
      r.totalTests === 2 &&
      r.unreachable.length === 0 &&
      r.reachable.join(",") === "tests/entry.test.ts,tests/leaf.test.ts"
  );
}

// 5) require / 动态 import() / export-from / 无后缀 index.ts 四种解析分支。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --test tests/entry.test.ts" }),
    "tests/entry.test.ts": [
      'const a = require("./req.test.ts");',
      'const b = await import("./dyn.test.ts");',
      'import { v } from "./dir";',
      "console.log(a, b, v);",
    ].join("\n"),
    "tests/dir/index.ts": 'export * from "../reexp.test.ts";',
    "tests/req.test.ts": "export const req = 1;",
    "tests/dyn.test.ts": "export const dyn = 2;",
    "tests/reexp.test.ts": "export const v = 3;",
  });
  const r = checkTestCoverage(dir);
  check(
    "require/动态 import/export-from/index.ts 可达",
    r.ok === true && r.totalTests === 4 && r.reachableTests === 4
  );
}

// 6) 注释里的 import 文本不算可达（防正则误判假绿）。
{
  const dir = fixture({
    "package.json": pkg({ test: "node --test tests/entry.test.ts" }),
    "tests/entry.test.ts": [
      '// import "./commented.test.ts";',
      '/* import "./block.test.ts"; */',
      "console.log('entry');",
    ].join("\n"),
    "tests/commented.test.ts": "console.log('line');",
    "tests/block.test.ts": "console.log('block');",
  });
  const r = checkTestCoverage(dir);
  check(
    "注释中的 import 不算可达",
    r.ok === false && r.unreachable.join(",") === "tests/block.test.ts,tests/commented.test.ts"
  );
}

// 7) 四个测试脚本键的入口都纳入闭包。
{
  const dir = fixture({
    "package.json": pkg({
      pretest: "node --test tests/p.test.ts",
      test: "node --test tests/t.test.ts",
      "test:contract": "node --test tests/c.test.ts",
      "test:coverage": "node --test --experimental-test-coverage tests/v.test.ts",
    }),
    "tests/p.test.ts": "console.log('p');",
    "tests/t.test.ts": "console.log('t');",
    "tests/c.test.ts": "console.log('c');",
    "tests/v.test.ts": "console.log('v');",
  });
  const r = checkTestCoverage(dir);
  check(
    "pretest/test/test:contract/test:coverage 入口全覆盖",
    r.ok === true && r.entries.length === 4 && r.reachableTests === 4 && r.totalTests === 4
  );
}

// 8) 缺 package.json 必须 fail-closed。
{
  const dir = fixture({ "tests/a.test.ts": "console.log('a');" });
  const r = checkTestCoverage(dir);
  check(
    "缺 package.json fail-closed",
    r.ok === false && r.error === "missing-package.json" && r.totalTests === 0
  );
}

// 9) 缺 tests 目录必须 fail-closed。
{
  const dir = fixture({ "package.json": pkg({ test: "node --test tests/a.test.ts" }) });
  const r = checkTestCoverage(dir);
  check("缺 tests 目录 fail-closed", r.ok === false && r.error === "missing-tests-dir");
}

// 10) CLI 通过 import.meta.url 定位仓库，cwd 切到 tmpdir 仍输出自身仓库结果。
{
  const r = spawnSync(process.execPath, [target, "--json"], {
    encoding: "utf8",
    cwd: os.tmpdir(),
  });
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    verdict = null;
  }
  const expectRoot = path.resolve(here, "..").replace(/\\/g, "/");
  check(
    "CLI 从外部 cwd 以 import.meta.url 定位仓库",
    verdict !== null && verdict.root === expectRoot && (r.status === 0 || r.status === 1)
  );
}

console.log(`结果: ${passed}/${total} 被正确捕获`);
process.exit(passed === total ? 0 : 1);
