#!/usr/bin/env node
/**
 * .ps1 编码与结构护栏（ci-suggestions #32）。
 *
 * 规则（单向，不误伤）：
 * - 含非 ASCII 字符的 .ps1 必须带 UTF-8 BOM（EF BB BF）；纯 ASCII 不强制。
 * - 顶层 param( 必须是跳过 #Requires / 注释后的首条语句；
 *   函数体内（大括号深度 >0）的局部 param( 不参与判定。
 *
 * 扫描范围：仓库内全部 *.ps1（scripts/、deploy/、根目录），不是只看 scripts/。
 * 用法：node scripts/check-ps1.mjs [--root <dir>]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const rootIdx = argv.indexOf("--root");
const SCAN_ROOT = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : ROOT;

export function hasBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

export function hasNonAscii(buf) {
  const body = hasBom(buf) ? buf.subarray(3) : buf;
  return /[^\x00-\x7f]/.test(body.toString("utf8"));
}

/** 轻量词法：剥离块注释 / 行注释 / 字符串，返回代码部分与块注释状态、大括号增量。 */
function scanLine(line, inBlock) {
  let code = "";
  let block = inBlock;
  let depthDelta = 0;
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (block) {
      if (ch === "#" && next === ">") {
        block = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote) {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "<" && next === "#") {
      block = true;
      i += 1;
      continue;
    }
    if (ch === "#") break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "{") depthDelta += 1;
    else if (ch === "}") depthDelta -= 1;
    code += ch;
  }
  return { code, inBlock: block, depthDelta };
}

export function structureErrors(text) {
  const lines = text.replace(/^\ufeff/, "").split(/\r?\n/);
  let inBlock = false;
  let depth = 0;
  let firstTopLine = null;
  const topParams = [];
  lines.forEach((raw, idx) => {
    const r = scanLine(raw, inBlock);
    inBlock = r.inBlock;
    const code = r.code;
    const lineNo = idx + 1;
    if (!code.trim()) return;
    if (/^\s*#requires\b/i.test(code)) return;
    if (depth === 0) {
      if (firstTopLine === null) firstTopLine = lineNo;
      if (/^\s*param\s*\(/i.test(code)) topParams.push(lineNo);
    }
    depth += r.depthDelta;
  });
  if (topParams.length === 0) return [];
  const earliest = Math.min(...topParams);
  if (earliest === firstTopLine) return [];
  return [`顶层 param( 不是首条语句（首个顶层语句 L${firstTopLine}，param 在 L${earliest}）`];
}

export function checkBuffer(buf) {
  const errs = [];
  if (hasNonAscii(buf) && !hasBom(buf)) errs.push("含非 ASCII 但无 UTF-8 BOM");
  errs.push(...structureErrors(buf.toString("utf8")));
  return errs;
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "node_modules" || name === ".next" || name === ".git") continue;
      yield* walk(p);
    } else if (name.toLowerCase().endsWith(".ps1")) {
      yield p;
    }
  }
}

function main() {
  const files = [...walk(SCAN_ROOT)].sort();
  const failures = [];
  for (const file of files) {
    const errs = checkBuffer(readFileSync(file));
    if (errs.length) failures.push({ file: relative(ROOT, file).split("\\").join("/"), errs });
  }
  for (const f of failures) {
    console.log(`FAIL ${f.file}: ${f.errs.join("; ")}`);
  }
  console.log(`扫描 ${files.length} 个 .ps1，违规 ${failures.length} 个`);
  process.exit(failures.length === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
