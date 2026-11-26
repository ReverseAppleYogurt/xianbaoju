#!/usr/bin/env node
/**
 * check-ps1.mjs 的可证伪负测 + 真实仓库扫描搭载。
 * check-guards.mjs:55-69 会自动枚举本脚本并要求输出 N/N pass。
 */
import { checkBuffer } from "./check-ps1.mjs";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
let pass = 0;
let total = 0;
function check(label, cond) {
  total += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (cond) pass += 1;
}

const cases = [
  { n: "中文无 BOM 必须 FAIL", b: Buffer.from("param()\n# 中文注释\n", "utf8"), ok: false },
  {
    n: "中文有 BOM PASS",
    b: Buffer.concat([BOM, Buffer.from("param()\n# 中文注释\n", "utf8")]),
    ok: true,
  },
  { n: "纯 ASCII 无 BOM PASS", b: Buffer.from("param()\n$x = 1\n", "ascii"), ok: true },
  {
    n: "顶层 param 前有语句必须 FAIL",
    b: Buffer.from("$x = 1\nparam([int]$P)\n", "ascii"),
    ok: false,
  },
  {
    n: "函数内 param 存在时 PASS",
    b: Buffer.from("param([int]$P)\nfunction F {\n param([string]$N)\n}\n", "ascii"),
    ok: true,
  },
  {
    n: "#Requires + 块注释后 param PASS",
    b: Buffer.concat([
      BOM,
      Buffer.from("#Requires -Version 5.1\n<#\n doc\n#>\nparam([int]$P)\n", "utf8"),
    ]),
    ok: true,
  },
  { n: "无 param 的纯注释脚本 PASS", b: Buffer.from("# just a comment\n", "ascii"), ok: true },
];
for (const c of cases) {
  const errs = checkBuffer(c.b);
  check(c.n, c.ok ? errs.length === 0 : errs.length > 0);
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "node_modules" || name === ".next" || name === ".git") continue;
      yield* walk(p);
    } else if (name.toLowerCase().endsWith(".ps1")) yield p;
  }
}
const real = [...walk(ROOT)].sort();
const realViolations = real
  .map((p) => ({ p, errs: checkBuffer(readFileSync(p)) }))
  .filter((x) => x.errs.length > 0);
check(`真实仓库 ${real.length} 个 .ps1 全部合规`, realViolations.length === 0);
for (const v of realViolations) console.error(`REAL_VIOLATION ${v.p}: ${v.errs.join("; ")}`);

console.log(`结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
