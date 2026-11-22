import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const node = process.execPath;
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-guards.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guardsneg-"));

// I5（独立评审）：mirror 必须覆盖所有核心判据分支，而不只是「有/无负测」。
//  - check-alpha：.negative.mjs 路径，真负测会把自己判红（输出 1/1 pass）
//  - check-beta ：--self-test 路径（输出 2/2 被正确捕获）
//  - check-workspace：无负测但命中 EXEMPT 的路径（名字与真实豁免表一致）
function mirror() {
  const d = path.join(tmp, `case-${fs.readdirSync(tmp).length}`);
  const sd = path.join(d, "scripts");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(
    path.join(sd, "check-alpha.mjs"),
    `const bad = process.argv.includes("--break");\nconsole.log(bad ? "FAIL broke" : "OK pass");\nprocess.exit(bad ? 1 : 0);\n`
  );
  // 夹具自身必须可证伪：用 import.meta.url 定位被测脚本，不能靠 cwd 猜相对路径
  // （否则 module-not-found 的 exit=1 会被误当「负向被抓」）。
  fs.writeFileSync(
    path.join(sd, "check-alpha.negative.mjs"),
    [
      `import { spawnSync } from "node:child_process";`,
      `import path from "node:path";`,
      `import { fileURLToPath } from "node:url";`,
      `const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-alpha.mjs");`,
      `const r = spawnSync(process.execPath, [target, "--break"], { encoding: "utf8" });`,
      `if (r.status !== 1 || !/FAIL broke/.test(r.stdout || "")) { console.log("FAIL negative not caught"); process.exit(1); }`,
      `console.log("PASS 负向被抓");`,
      `console.log("结果: 1/1 pass");`,
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(sd, "check-beta.mjs"),
    `if (process.argv.includes("--self-test")) {\n  console.log("beta 负向用例：2/2 被正确捕获");\n  process.exit(0);\n}\nconsole.log("OK beta");\n`
  );
  fs.writeFileSync(path.join(sd, "check-workspace.mjs"), `console.log("OK exempt");\n`);
  return d;
}

function runJson(d) {
  let out = "";
  let code = 0;
  try {
    out = execFileSync(node, [script, "--json", "--root", d], { encoding: "utf8" });
  } catch (e) {
    out = e.stdout || "";
    code = e.status || 1;
  }
  try {
    return { code, verdict: JSON.parse(out), out };
  } catch {
    return { code, verdict: null, out };
  }
}

function row(verdict, id) {
  return verdict?.rows?.find((r) => r.id === id) || null;
}

let pass = 0;
let total = 0;

function check(label, cond, verdict) {
  total++;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) console.log(JSON.stringify(verdict));
  else pass++;
}

// 0) 基线：negative-file + self-test + EXEMPT 三条分支全 OK
{
  const r = runJson(mirror());
  check(
    "基线（负测 + self-test + EXEMPT）全 OK",
    r.code === 0 &&
      r.verdict?.ok === true &&
      row(r.verdict, "assertion-falsifiability")?.ok === true,
    r.verdict
  );
}

// 1) 新增一个既无负测、又未登记豁免的护栏 → negative-self-tests 必须 FAIL
{
  const d = mirror();
  fs.writeFileSync(path.join(d, "scripts", "check-unprotected.mjs"), `console.log("OK");\n`);
  const r = runJson(d);
  check(
    "无负测且未豁免的护栏被抓",
    r.code === 1 && row(r.verdict, "negative-self-tests")?.ok === false,
    r.verdict
  );
}

// 2) 假负测：输出只有 "PASS fake"、无可核验计数 → 必须 FAIL
{
  const d = mirror();
  fs.writeFileSync(
    path.join(d, "scripts", "check-alpha.negative.mjs"),
    `console.log("PASS fake");\n`
  );
  const r = runJson(d);
  check(
    "假负测（无用例计数）被抓",
    r.code === 1 && row(r.verdict, "negative-self-tests")?.ok === false,
    r.verdict
  );
}

// 3) B1 核心：分子≠分母（1/2 pass）→ 必须 FAIL（旧实现只校验分子≥1 会假绿）
{
  const d = mirror();
  fs.writeFileSync(
    path.join(d, "scripts", "check-alpha.negative.mjs"),
    `console.log("结果: 1/2 pass");\n`
  );
  const r = runJson(d);
  check(
    "未全捕获（1/2 pass）被抓",
    r.code === 1 && row(r.verdict, "negative-self-tests")?.ok === false,
    r.verdict
  );
}

// 4) B1 self-test 分支：2/2 改成 1/2 → 必须 FAIL
{
  const d = mirror();
  fs.writeFileSync(
    path.join(d, "scripts", "check-beta.mjs"),
    `if (process.argv.includes("--self-test")) {\n  console.log("beta 负向用例：1/2 被正确捕获");\n  process.exit(0);\n}\nconsole.log("OK beta");\n`
  );
  const r = runJson(d);
  check(
    "self-test 未全捕获（1/2）被抓",
    r.code === 1 && row(r.verdict, "negative-self-tests")?.ok === false,
    r.verdict
  );
}

// 5) I4 核心：check() 被 && 串联 → assertion-falsifiability 必须 FAIL
{
  const d = mirror();
  fs.writeFileSync(
    path.join(d, "scripts", "check-chained.mjs"),
    `const checks = [];\nconst check = (n, ok) => checks.push({ n, ok });\ncheck("a", true) && check("b", true);\nconsole.log("OK");\n`
  );
  fs.writeFileSync(
    path.join(d, "scripts", "check-chained.negative.mjs"),
    `console.log("结果: 1/1 pass");\n`
  );
  const r = runJson(d);
  check(
    "check() 串联 && 被抓",
    r.code === 1 && row(r.verdict, "assertion-falsifiability")?.ok === false,
    r.verdict
  );
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
