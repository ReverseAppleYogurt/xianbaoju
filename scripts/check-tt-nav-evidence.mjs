#!/usr/bin/env node
/**
 * Trusted Types 结论证据门槛只读巡检（对应 ci-suggestions #21）。
 *
 * 背景：TT 结论曾两次把「首屏 SSR 绿」外推成「默认强制 TT 全路径安全」，
 * 且两边引用的证据都未落盘。本脚本把「结论必须挂证据 + 声明导航路径」变成机器检查。
 *
 * 三项检查（只读，不产出放行结论、不接 verify.mjs 判定）：
 *  1) e2e/ 存在「站内点击 / 登录后跳转」且声明 errors fixture 的用例。
 *  2) docs 中带「安全 / 正常渲染 / 通过」的 TT 结论段落，必须同时出现 artifacts/ 路径与
 *     「首屏 SSR / 软导航」适用范围字样。历史被证伪但保留的原文（10.2 订正块之前）不算结论，
 *     以其后是否存在订正块为准——订正块本身必须带证据路径与两路径范围。
 *  3) artifacts/ 下 tt-ab-* 目录存在 HEAD.txt + tt-off.log + tt-on.log，且两份日志锚定 HEAD 一致。
 *
 * 用法：node scripts/check-tt-nav-evidence.mjs [--json] [--root <dir>]
 * 退出码：0 = 全过；1 = 有 FAIL。
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const rootIdx = argv.indexOf("--root");
const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : process.cwd();

const rows = [];
const add = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");

// 1) 软导航 E2E：客户端点击 + errors fixture
const e2eDir = path.join(root, "e2e");
const e2eFiles = fs.existsSync(e2eDir)
  ? fs.readdirSync(e2eDir).filter((f) => f.endsWith(".ts"))
  : [];
const navCases = [];
for (const f of e2eFiles) {
  const t = read(path.join(e2eDir, f));
  // 按 test(...) 块粗切；只认「站内 <a> 点击 + waitForURL 站内路径」为软导航，
  // 不能把 page.goto('/login') + 表单提交的硬导航用例算进来（它们走不到 TT 拦截路径）。
  const blocks = t.split(/(?=test\()/);
  for (const b of blocks) {
    if (!/test\s*\(/.test(b)) continue;
    const hasClientNav = /\.click\s*\(/.test(b) && /waitForURL\s*\(/.test(b);
    const hasErrors = /\berrors\b/.test(b) && /toHaveCount\(0\)|toEqual\(\[\]\)/.test(b);
    if (hasClientNav && hasErrors) {
      const title = (b.match(/test\s*\(\s*['"`]([^'"`]+)['"`]/) || [])[1] || "(unnamed)";
      navCases.push(`${f}: ${title}`);
    }
  }
}
// 定点哨兵：home.spec.ts 的「站内软导航」用例是复现 TT 拦截的唯一真用例（见 A/B evidence），
// 必须存在且带 errors fixture —— 否则上面泛化匹配被删也不得放行（防硬导航用例灌水）。
const homeSpec = read(path.join(e2eDir, "home.spec.ts"));
const sentinelOk =
  /站内软导航/.test(homeSpec) &&
  /\.chan-bar\s+a/.test(homeSpec) &&
  /\.click\s*\(/.test(homeSpec) &&
  /waitForURL/.test(homeSpec) &&
  /\{\s*page\s*,\s*errors\s*\}/.test(homeSpec) &&
  /expect\(errors\)\.toEqual\(\[\]\)/.test(homeSpec);
add(
  "soft-nav-e2e",
  navCases.length > 0 && sentinelOk,
  navCases.length
    ? `站内点击+errors 用例 ${navCases.length} 条：${navCases.join(" | ")}；home.spec.ts 软导航哨兵 ${sentinelOk ? "在" : "缺失/被弱化"}`
    : "e2e/ 无「站内点击 + waitForURL + errors fixture」用例"
);

// 2) TT 结论段落：证据路径 + 适用范围（段落级，容忍被订正保留的历史原文）
const scopeWords = /首屏\s*SSR|软导航|懒加载\s*chunk/;
const artifactWord = /artifacts\//;
const conclusionWords = /默认强制\s*TT\s*安全|TT.*正常渲染|Trusted Types.*(安全|正常渲染)/;
const docsToCheck = ["docs/BUG经验录.md", "docs/ci-suggestions.md"];
const docIssues = [];
for (const rel of docsToCheck) {
  const t = read(path.join(root, rel));
  if (!t) continue;
  // 按 ### 小节或表格行分段
  const paras = t.split(/\n\s*\n/);
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    if (!conclusionWords.test(p)) continue;
    const hasEvidence = artifactWord.test(p);
    const hasScope = scopeWords.test(p);
    if (hasEvidence && hasScope) continue;
    // 10.2 历史原文「默认强制 TT 安全」允许无证据——只要其后 3 段内存在订正块且订正块带证据+范围
    const isHistorical = /默认强制\s*TT\s*安全/.test(p) && !hasEvidence;
    if (isHistorical) {
      const after = paras.slice(i + 1, i + 5).join("\n");
      if (/订正/.test(after) && artifactWord.test(after) && scopeWords.test(after)) continue;
    }
    // 表格行：证据列常在下一段或同一行，用相邻段落兜底
    const neighbor = paras.slice(Math.max(0, i - 1), i + 2).join("\n");
    if (artifactWord.test(neighbor) && scopeWords.test(neighbor)) continue;
    const lineNo = t.slice(0, t.indexOf(p)).split(/\n/).length;
    docIssues.push(`${rel}:${lineNo} TT 结论缺证据路径或导航范围：「${p.trim().slice(0, 60)}…」`);
  }
}
add(
  "tt-conclusion-evidence",
  docIssues.length === 0,
  docIssues.length
    ? docIssues.join("; ")
    : "带安全/正常渲染的 TT 结论均挂 artifacts 路径并声明首屏 SSR/软导航范围"
);

// 3) A/B 落盘证据：三文件齐备 + 两日志 HEAD 一致。
//    证据被 .gitignore 忽略，干净 checkout / CI runner 无 artifacts/ 时跳过（否则接 CI 必假红）；
//    本地有该目录时仍严格校验，负测 mirror 也照常判红。
const artifactsPresent = fs.existsSync(path.join(root, "artifacts"));
const abDirs = artifactsPresent
  ? fs
      .readdirSync(path.join(root, "artifacts"))
      .filter(
        (d) => /^tt-ab-/.test(d) && fs.statSync(path.join(root, "artifacts", d)).isDirectory()
      )
  : [];
const abIssues = [];
const deprecated = [];
const valid = [];
for (const d of abDirs) {
  const dir = path.join(root, "artifacts", d);
  const need = ["HEAD.txt", "tt-off.log", "tt-on.log"];
  const missing = need.filter((f) => !fs.existsSync(path.join(dir, f)));
  if (missing.length) {
    abIssues.push(`${d}: 缺 ${missing.join(",")}`);
    continue;
  }
  const headOf = (f) => {
    // 有效实验日志首行为「ANCHOR HEAD=<sha> ...」；旧版/废弃实验无此行
    const m = read(path.join(dir, f)).match(/ANCHOR\s+HEAD=([0-9a-f]{7,40})/i);
    return m ? m[1] : null;
  };
  const h1 = headOf("tt-off.log");
  const h2 = headOf("tt-on.log");
  if (!h1 || !h2) {
    deprecated.push(d); // 无锚定 = 被订正废弃的实验，不计入
    continue;
  }
  if (h1 !== h2)
    abIssues.push(`${d}: 两日志 ANCHOR HEAD 不一致 (${h1.slice(0, 7)} vs ${h2.slice(0, 7)})`);
  else valid.push(`${d} HEAD=${h1.slice(0, 7)}`);
}
add(
  "tt-ab-evidence",
  artifactsPresent ? valid.length > 0 && abIssues.length === 0 : true,
  !artifactsPresent
    ? "SKIP：干净 checkout 无 artifacts/（证据被 .gitignore 忽略），跳过 A/B 证据校验"
    : abDirs.length === 0
      ? "artifacts/ 下无 tt-ab-* 实验目录"
      : abIssues.length
        ? abIssues.join("; ")
        : valid.length
          ? `有效 A/B 证据齐备且 HEAD 一致（${valid.join(", ")}）${deprecated.length ? `；跳过无锚定的废弃实验 ${deprecated.join(",")}` : ""}`
          : "所有 tt-ab-* 实验均无 ANCHOR HEAD 行（证据不足）"
);

const failed = rows.filter((r) => !r.ok);
const verdict = { ok: failed.length === 0, failed: failed.length, rows };
const text = asJson
  ? JSON.stringify(verdict, null, 2)
  : rows.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.id.padEnd(24)} ${r.detail}`).join("\n") +
    `\n\n结果：${verdict.ok ? "PASS" : "FAIL"}（failed=${verdict.failed}）`;
console.log(text);
process.exit(verdict.ok ? 0 : 1);
