#!/usr/bin/env node
/**
 * 护栏元巡检（对应 ci-suggestions #24）：判据脚本自己误判已复发 2 次，
 * 本脚本把「每个护栏都有可证伪的负向自测」变成机器检查。
 *
 * 三件事（只读，不产出放行结论、不接 verify.mjs 判定）：
 *  1) 枚举 scripts/check-*.mjs：
 *     - 有同名 <name>.negative.mjs  → 执行它，要求 exit=0 且其输出含 "pass"（用例真的跑过）
 *     - 或内建 `--self-test`        → 执行 `node <file> --self-test`，要求 exit=0
 *     - 二者皆无                    → 必须在 EXEMPT 清单登记理由，否则 FAIL（杜绝静默漏检）
 *  2) 静态检查：check-*.mjs 中 `&&` 不得出现在 `check(` 调用之外（#24 的假绿根因之一）。
 *  3) 输出 JSON 到 --out（默认 artifacts/guards-meta-<ts>.json）。
 *
 * 用法：node scripts/check-guards.mjs [--json] [--out <file>] [--root <dir>]
 * 退出码：0 = 全过；1 = 有 FAIL。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const rootIdx = argv.indexOf("--root");
const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : process.cwd();
const outIdx = argv.indexOf("--out");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-");
const outFile =
  outIdx >= 0 ? argv[outIdx + 1] : path.join(root, "artifacts", `guards-meta-${stamp}.json`);
const asJson = argv.includes("--json");
const scriptsDir = path.join(root, "scripts");

// 无负测入口的巡检脚本必须显式登记理由（#24：登记豁免而不是静默跳过）
// I3（独立评审 2026-11-22）：check-security-headers 已补真实负测（本地 HTTP server 喂缺头响应），
// 原「由 check-tt-nav-evidence 覆盖」理由不成立，撤销豁免。
const EXEMPT = {
  "check-build-context.mjs": "构建上下文门禁，易失断言少；负向覆盖由 build 步骤本身提供",
  "check-constraints.mjs": "constraints schema 校验，由 verify:constraints 自身负向数据覆盖",
  "check-docker.mjs": "Dockerfile/compose 静态检查，负向用例在工作区 docker-negative-test.mjs",
  "check-evidence.mjs": "证据包字段校验，由 verify 步骤 8/8 契约覆盖",
  "check-prod-config.mjs": "生产配置检查，依赖真实 .next 产物，无独立负测入口",
  "check-workspace.mjs": "工作区前置自检（磁盘/幽灵文件），环境依赖强、无负测入口",
};

// 解析负测的用例计数。兼容三种真实格式：
//   「结果: 4/4 pass」「负向用例：10/10 被正确捕获」「结果: 4 pass / 0 fail」
// 返回 null 表示输出里没有可核验计数（即空口 PASS 的假负测）。
function parseCases(text) {
  const m1 = text.match(/(\d+)\s*\/\s*(\d+)\s*(?:被正确捕获|pass)/);
  if (m1) return { passed: Number(m1[1]), total: Number(m1[2]) };
  const m2 = text.match(/(\d+)\s*pass\s*\/\s*(\d+)\s*fail/i);
  if (m2) return { passed: Number(m2[1]), total: Number(m2[1]) + Number(m2[2]) };
  return null;
}

const rows = [];
const add = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });
const SELF = path.basename(fileURLToPath(import.meta.url));
const guards = fs
  .readdirSync(scriptsDir)
  .filter(
    (f) => /^check-.*\.mjs$/.test(f) && !/\.negative\.mjs$/.test(f) && f !== SELF // 元巡检自身不检查自己（它含 --self-test 字符串但不是被检护栏）
  )
  .sort();

// 1) 每个护栏必须有可证伪的负向自测（或显式豁免）
const negIssues = [];
const negPassed = [];
for (const f of guards) {
  const negFile = path.join(scriptsDir, f.replace(/\.mjs$/, ".negative.mjs"));
  let cmd = null;
  let label = null;
  if (fs.existsSync(negFile)) {
    cmd = [negFile];
    label = "negative-file";
  } else if (/\-\-self\-test/.test(fs.readFileSync(path.join(scriptsDir, f), "utf8"))) {
    cmd = [path.join(scriptsDir, f), "--self-test"];
    label = "self-test";
  } else {
    if (EXEMPT[f]) {
      negPassed.push(`${f}: EXEMPT（${EXEMPT[f]}）`);
    } else {
      negIssues.push(`${f}: 无 .negative.mjs、无 --self-test，且未登记豁免`);
    }
    continue;
  }
  const r = spawnSync(process.execPath, cmd, { encoding: "utf8", cwd: root });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  // B1（独立评审 2026-11-22）：只要求「至少 1 个用例」不够，必须「全部被捕获」。
  // 空口 `console.log("PASS fake")` 无计数；「1/2 pass」分子≠分母；两者都判假负测。
  const c = parseCases(out);
  const allCaught = r.status === 0 && c && c.total >= 1 && c.passed === c.total;
  if (!allCaught) {
    const why =
      r.status !== 0
        ? ` err=${out.slice(-160)}`
        : !c || c.total < 1
          ? " 无可核验用例计数（疑似假负测）"
          : " 未全捕获（分子≠分母，疑似假负测）";
    negIssues.push(
      `${f}: ${label} exit=${r.status} cases=${c ? `${c.passed}/${c.total}` : "n/a"}${why}`
    );
  } else {
    negPassed.push(`${f}: ${label} exit=0 cases=${c.passed}/${c.total} 全捕获`);
  }
}
add(
  "negative-self-tests",
  negIssues.length === 0,
  negIssues.length
    ? negIssues.join("; ")
    : `${negPassed.length} 个护栏均有负测或已登记豁免：${negPassed.join(" | ")}`
);

// 2) I4（独立评审）：完全靠负测执行覆盖不够，补「精确版」静态检查——
//    只拦 `check(...) && ...` / `... && check(...)` 这类让断言本身短路的串联（19.5 根因），
//    不碰 if/filter 与 check() 参数内部的合法 &&（零误报）。负测执行仍作兜底。
const chained = [];
for (const f of guards) {
  const src = fs
    .readFileSync(path.join(scriptsDir, f), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  if (/&&\s*check\s*\(|check\s*\((?:[^()]|\([^()]*\))*\)\s*&&/.test(src)) chained.push(f);
}
add(
  "assertion-falsifiability",
  negIssues.length === 0 && chained.length === 0,
  chained.length
    ? `check() 被 && 串联，断言会短路：${chained.join(", ")}`
    : `无 check() 串联 &&；断言可证伪性另由 ${negPassed.length} 个负测执行覆盖`
);

const failed = rows.filter((r) => !r.ok);
const verdict = {
  ok: failed.length === 0,
  failed: failed.length,
  guards: guards.length,
  rows,
};
const text = asJson
  ? JSON.stringify(verdict, null, 2)
  : rows.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.id.padEnd(24)} ${r.detail}`).join("\n") +
    `\n\n结果：${verdict.ok ? "PASS" : "FAIL"}（failed=${verdict.failed}, guards=${verdict.guards}）`;
console.log(text);
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(verdict, null, 2) + "\n");
}
process.exit(verdict.ok ? 0 : 1);
