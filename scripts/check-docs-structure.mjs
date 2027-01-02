#!/usr/bin/env node
/**
 * 文档结构只读巡检（对应 ci-suggestions #22，章号错位已复发 3 次）。
 *
 * 检查三件事（只产出结论，不改放行判定、不改任何文件）：
 * 1) docs/BUG经验录.md 的 `## 中文数字、` 章号唯一、按序出现；`### N.M[c]` 小节号的 N 与当前章一致。
 * 2) docs/ci-suggestions.md 的 `## #N` 编号唯一且单调递增（无编号章节允许，但要能识别）。
 * 3) 文中 `<path>:<line>` 引用不越界、`artifacts/<...>` 路径真实存在（用 fs.existsSync，不用尊重 .gitignore 的搜索）。
 *
 * 用法：node scripts/check-docs-structure.mjs [--json] [--root <dir>]
 * 退出码：0 = 全部通过；1 = 有 FAIL。
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const rootIdx = argv.indexOf("--root");
const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : process.cwd();
const bugLog = path.join(root, "docs/BUG经验录.md");
const suggestions = path.join(root, "docs/ci-suggestions.md");

const rows = [];
const add = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });
const cnDigit = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 中文数字转阿拉伯：支持 0-999（一..九 / 十 / 十一..九十九 / 一百 / 一百零一），非法串返回 -1
const cnToArabic = (s) => {
  if (typeof s !== "string" || !s) return -1;
  let section = 0;
  let number = 0;
  for (const ch of s) {
    if (ch === "百") {
      section += (number || 1) * 100;
      number = 0;
    } else if (ch === "十") {
      section += (number || 1) * 10;
      number = 0;
    } else if (ch === "零") {
      /* placeholder */
    } else {
      const d = cnDigit[ch];
      if (d === undefined) return -1;
      number = d;
    }
  }
  return section + number;
};

// 1) BUG经验录章号 / 小节号
const bugText = fs.readFileSync(bugLog, "utf8");
const bugLines = bugText.split(/\r?\n/);
let currentChapter = 0;
const seenChapters = new Set();
let lastChapterIdx = -1;
const chapterIssues = [];
const subIssues = [];
for (let i = 0; i < bugLines.length; i++) {
  const line = bugLines[i];
  const ch = line.match(/^##\s+([一二三四五六七八九十百零]+)、/);
  if (ch) {
    const n = cnToArabic(ch[1]);
    if (n < 0) chapterIssues.push(`L${i + 1} 无法解析章号「${ch[1]}」`);
    if (seenChapters.has(n)) chapterIssues.push(`L${i + 1} 章号「${ch[1]}」重复`);
    seenChapters.add(n);
    if (n <= lastChapterIdx) chapterIssues.push(`L${i + 1} 章号「${ch[1]}」非单调递增`);
    lastChapterIdx = n;
    currentChapter = n;
    continue;
  }
  // #70 fail-closed：章级标题但章号写成阿拉伯数字（`## 109、` / `## 109. xxx` / `## 第109章`）
  // ——旧实现只匹配中文数字章号会把这类非法标题静默忽略，此处显式报错。
  if (/^##\s+(?:第)?\d+\s*(?:[章、]|\.)/.test(line)) {
    chapterIssues.push(`L${i + 1} 章号须用中文数字（发现「${line.slice(0, 24)}」）`);
    continue;
  }
  const sub = line.match(/^###\s+(\d+)\.(\d+)([a-z]?)\s/);
  if (sub) {
    const parent = Number(sub[1]);
    if (parent !== currentChapter)
      subIssues.push(`L${i + 1} 小节 ${sub[1]}.${sub[2]}${sub[3]} 不属当前第 ${currentChapter} 章`);
  }
}
add(
  "buglog-chapters",
  chapterIssues.length === 0,
  chapterIssues.length ? chapterIssues.join("; ") : `${seenChapters.size} 个章号唯一且递增`
);
add(
  "buglog-subsections",
  subIssues.length === 0,
  subIssues.length ? subIssues.join("; ") : "小节号均属当前章"
);

// 2) ci-suggestions #N 编号
const sugText = fs.readFileSync(suggestions, "utf8");
const sugLines = sugText.split(/\r?\n/);
const seenSug = new Set();
const sugIssues = [];
let lastSug = 0;
let sugCount = 0;
for (let i = 0; i < sugLines.length; i++) {
  const m = sugLines[i].match(/^##\s+#(\d+)\s/);
  if (!m) continue;
  const n = Number(m[1]);
  sugCount++;
  if (seenSug.has(n)) sugIssues.push(`L${i + 1} #${n} 重复`);
  seenSug.add(n);
  if (n < lastSug) sugIssues.push(`L${i + 1} #${n} 小于前一编号 #${lastSug}`);
  lastSug = n;
}
add(
  "suggestions-numbering",
  sugIssues.length === 0,
  sugIssues.length ? sugIssues.join("; ") : `${sugCount} 个 #N 唯一且非递减`
);

// 3) 文中 path:line 引用与 artifacts/ 路径
const lineRefIssues = [];
const artifactIssues = [];
// 证据文件被 .gitignore 忽略，干净 checkout / CI runner 上 artifacts/ 根本不存在。
// 此时跳过「路径真实存在」校验（否则接进 CI 必假红）；本地有该目录时仍严格校验。
const artifactsPresent = fs.existsSync(path.join(root, "artifacts"));
for (const [name, text] of [
  ["BUG经验录.md", bugText],
  ["ci-suggestions.md", sugText],
]) {
  const refRe = /([\w./()\-]+\.(?:ts|tsx|mjs|js|json|md|sh|conf|yml|yaml|sql|ps1)):(\d+)/g;
  let m;
  while ((m = refRe.exec(text)) !== null) {
    const p = path.resolve(root, m[1]);
    if (!fs.existsSync(p)) continue; // 绝对路径或历史文件名，跳过（避免误伤）
    const ln = Number(m[2]);
    const total = fs.readFileSync(p, "utf8").split(/\r?\n/).length;
    if (ln > total) lineRefIssues.push(`${name}:${m[1]}:${m[2]} 超出文件行数 ${total}`);
  }
  // 只校验「明确完整文件名」的引用（带已知扩展名且以扩展名结尾）；
  // artifacts/verify-* / artifacts/tt-ab- / XXX-<timestamp>.jsonl 这类前缀或历史/线上路径跳过——
  // 它们是模式描述或线上容器内路径，本地不存在属正常，不能判 FAIL（避免假阳性）。
  const artRe = /artifacts\/[\w./\-]+\.(?:json|txt|log|md|png|jpg|zip|html|jsonl)/g;
  while ((m = artRe.exec(text)) !== null) {
    const rel = m[0];
    if (/[-_]\d{6,}\./.test(rel)) continue; // 带时间戳的快照文件（多为线上/历史），跳过
    if (/\d{8}T?\d*/.test(rel)) continue; // 日期戳命名，跳过
    if (!fs.existsSync(path.resolve(root, rel))) artifactIssues.push(`${name}: ${rel} 不存在`);
  }
}
add(
  "line-refs",
  lineRefIssues.length === 0,
  lineRefIssues.length ? lineRefIssues.slice(0, 20).join("; ") : "所有 path:line 引用未越界"
);
add(
  "artifact-refs",
  !artifactsPresent || artifactIssues.length === 0,
  !artifactsPresent
    ? "SKIP：干净 checkout 无 artifacts/（证据被 .gitignore 忽略），跳过路径存在性校验"
    : artifactIssues.length
      ? `${artifactIssues.length} 处缺失，如 ${artifactIssues.slice(0, 8).join("; ")}`
      : "文中引用的 artifacts/ 路径均存在"
);

const failed = rows.filter((r) => !r.ok);
const verdict = { ok: failed.length === 0, failed: failed.length, rows };
const text = asJson
  ? JSON.stringify(verdict, null, 2)
  : rows.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.id.padEnd(24)} ${r.detail}`).join("\n") +
    `\n\n结果：${verdict.ok ? "PASS" : "FAIL"}（failed=${verdict.failed}）`;
console.log(text);
process.exit(verdict.ok ? 0 : 1);
