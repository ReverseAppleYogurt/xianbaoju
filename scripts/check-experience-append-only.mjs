#!/usr/bin/env node
/**
 * 经验文档 append-only 门禁（对应 ci-suggestions #67，2026-12-31）。
 *
 * 动机：多会话并发写经验真值文档已 3 次整章覆盖丢失（BUG经验录 167.7 / #67）：
 * d9063f9 丢第166章；d9c2304 丢 166/167/168 三章且回退 164 标题；9bea5e5 丢第169章+#67。
 * 需要一道守卫：删除必须显式声明，整章丢失直接红。
 *
 * 判定（只读，不改任何文件；受保护文件：docs/BUG经验录.md、docs/ci-suggestions.md）：
 * 1) 非标题删除行必须由提交信息 trailer `AppendOnly-Allow: <repo相对路径>=<允许删除行数>`
 *    覆盖（按文件求和）。标题豁免集：BUG经验录 = 章标题 + 小节标题（`### N.M[c]`，与
 *    check-docs-structure 同口径——重编号属结构操作免声明，整章/整节内容丢失仍被规则 3/4
 *    拦截）；ci-suggestions = `## #N` 行。
 * 2) 声明了不受保护路径 → FAIL（防声明乱写）；声明行格式非法 → FAIL。
 * 3) BUG经验录：base 全部章标题必须在 head 存在（标题 = 去掉 `## ` 与 `第X章/X、` 前缀后的
 *    剩余文本，支持重编号 166→168）；整章丢失 → FAIL。
 * 4) BUG经验录：head 末章号不得小于 base 末章号。
 * 5) ci-suggestions：base 的 `## #N` 编号集合必须是 head 集合的子集。
 *
 * 实现说明：生产路径的删除行集合取自 `git diff --no-color -U0 <base> <head> -- <file>` 的
 * hunk 内删除行（parseUnifiedDiffDeleted：仅在 `@@` hunk 内收集 `-` 开头行，hunk 外文件头
 * 一律不算，`--` 开头正文行输出为 `---foo` 也不被误当文件头——修 ci-suggestions #69②）；
 * git 调用全部用 execFileSync 数组参数（防注入），并统一
 * core.quotepath=false（中文路径不被八进制转义）。self-test 不依赖 git，用内置纯文本
 * LCS diff（diffDeletedLines）对合成文本算删除行，两者语义一致（同一行集合定义）。
 *
 * 用法：
 *   node scripts/check-experience-append-only.mjs --base <git-ref> [--head <git-ref>] [--json]
 *   node scripts/check-experience-append-only.mjs --self-test
 * 退出码：0 = PASS；1 = FAIL；--self-test 有失败也是 1。
 * （self-test 末行打印「N/N 被正确捕获」，供 check-guards.mjs parseCases 核验非假负测。）
 * SKIP（exit 0，fail-open）：--base 缺失 / 全 0 SHA / 基线解析失败——由改动路径白名单
 * （check-diff-scope）与文档结构门禁（check-docs-structure）fail-closed 兜底；
 * 受保护文件在基线中不存在（新建）→ 只跳过该文件并注明。
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GIT = process.env.GIT_BIN || "git";
const GIT_OPTS = ["-c", "core.quotepath=false"];
const MAX_BUFFER = 64 * 1024 * 1024;

// 受保护的经验真值文档（append-only 集合）
const PROTECTED_FILES = ["docs/BUG经验录.md", "docs/ci-suggestions.md"];
// 章标题：`## 第166章、` / `## 十六、` / `## 109、`（#70：兼容阿拉伯数字章号）
const CHAPTER_RE = /^##\s+(?:第)?([一二三四五六七八九十百零]+|\d+)(?:章|、)\s*(.*)$/;
// 小节标题：`### 164.1[c] `（check-docs-structure 同口径；重编号免声明，整章丢失仍被规则 3 拦）
const SECTION_RE = /^###\s+\d+\.\d+[a-z]?\s/;
// 建议标题：`## #67 xxx`
const SUGGESTION_RE = /^##\s+#(\d+)\s/;

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const selfTest = argv.includes("--self-test");
const baseIdx = argv.indexOf("--base");
const baseArg = baseIdx >= 0 ? argv[baseIdx + 1] || "" : "";
const headIdx = argv.indexOf("--head");
const headArg = headIdx >= 0 ? argv[headIdx + 1] || "HEAD" : "HEAD";

const cnDigit = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 中文数字转阿拉伯：支持 0-999（含 百/十/零），非法串返回 -1（逻辑与 check-docs-structure.mjs 一致）；
// #70：纯阿拉伯数字串直接返回 Number(s)（`## 109、` 视为章标题）。
const cnToArabic = (s) => {
  if (typeof s !== "string" || !s) return -1;
  if (/^\d+$/.test(s)) return Number(s);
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

/** 解析 BUG经验录 全部章标题：{num, title}（title = 去掉 `## ` 与章号前缀后 trim）。 */
function parseChapters(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(CHAPTER_RE);
    if (!m) continue;
    out.push({ num: cnToArabic(m[1]), title: m[2].trim() });
  }
  return out;
}

/** 解析 ci-suggestions 全部 `## #N` 编号。 */
function parseSuggestionNums(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(SUGGESTION_RE);
    if (m) out.push(Number(m[1]));
  }
  return out;
}

/**
 * 纯文本 diff 的删除行集合（self-test 用，不走 git）：
 * 先掐掉公共前缀/后缀，剩余段做经典 LCS 行对齐，落在 base 侧未匹配的行即删除行。
 * 生产路径改用 git diff -U0 的删除行（见 gitDiffDeleted），两者定义一致。
 */
function diffDeletedLines(baseText, headText) {
  const a = String(baseText).split(/\r?\n/);
  const b = String(headText).split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ra = a.slice(start, endA);
  const rb = b.slice(start, endB);
  const m = ra.length;
  const n = rb.length;
  // LCS DP（合成文本都很小，O(m*n) 足够）
  const dp = new Int32Array((m + 1) * (n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * (n + 1) + j] =
        ra[i] === rb[j]
          ? dp[(i + 1) * (n + 1) + j + 1] + 1
          : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + j + 1]);
    }
  }
  const deleted = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (ra[i] === rb[j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + j + 1]) {
      deleted.push(ra[i]);
      i++;
    } else {
      j++;
    }
  }
  for (; i < m; i++) deleted.push(ra[i]);
  return deleted;
}

/**
 * 纯函数：解析 unified diff 文本 → 删除行数组（去掉行首单个 `-`）。
 * hunk 感知（修 #69② fail-open）：`@@` 进入/重置 hunk 状态，`diff --git ` 退出 hunk 状态；
 * 仅在 hunk 内收集以单个 `-` 开头的行并 slice(1)。hunk 之前的文件头（diff --git / index /
 * --- a/x / +++ b/x）一律不算删除行；hunk 内删除行即使输出为 `---foo`（原内容 `--foo`）或
 * `--- a/x` 也是删除行，必须捕获。
 */
function parseUnifiedDiffDeleted(text) {
  const out = [];
  let inHunk = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) out.push(line.slice(1));
  }
  return out;
}

/** 生产路径：git diff -U0 的删除行集合（hunk 感知解析，见 parseUnifiedDiffDeleted）。 */
function gitDiffDeleted(base, head, filePath) {
  const text = git(["diff", "--no-color", "-U0", base, head, "--", filePath]);
  return parseUnifiedDiffDeleted(text);
}

const shortLine = (line) => (line.length > 40 ? `${line.slice(0, 37)}...` : line);

/**
 * 纯判定函数：对单文件给出结论。self-test 直接喂合成文本（内部用 diffDeletedLines），
 * 生产路径传入 git diff -U0 的删除行集合（deleted）。
 * declared：该文件被提交信息 AppendOnly-Allow 声明的允许删除行数（已按文件求和）。
 */
function evaluateFile({ path: filePath, baseText, headText, declared, deleted }) {
  const isBugLog = filePath === "docs/BUG经验录.md";
  const issues = [];
  const deletedLines_ = Array.isArray(deleted) ? deleted : diffDeletedLines(baseText, headText);
  // 标题豁免集：BUG经验录 = 章标题 + 小节标题（重编号属结构操作）；ci-suggestions = `## #N`
  const isTitleLine = (line) =>
    isBugLog ? CHAPTER_RE.test(line) || SECTION_RE.test(line) : SUGGESTION_RE.test(line);
  const nonTitle = deletedLines_.filter((line) => !isTitleLine(line));
  if (nonTitle.length > declared) {
    issues.push(
      `非标题删除 ${nonTitle.length} 行仅声明 ${declared} 行，缺口 ${nonTitle.length - declared} 行，如：` +
        nonTitle
          .slice(0, 3)
          .map((l) => `「${shortLine(l)}」`)
          .join(" / ")
    );
  }
  const detail = { deleted: deletedLines_.length, nonTitle: nonTitle.length, declared };
  if (isBugLog) {
    const baseCh = parseChapters(baseText);
    const headCh = parseChapters(headText);
    const headTitles = new Set(headCh.map((c) => c.title));
    const lost = baseCh.filter((c) => !headTitles.has(c.title)).map((c) => c.title);
    if (lost.length) issues.push(`丢失章标题 ${lost.length} 个：${lost.join("、")}`);
    const lastBase = [...baseCh].reverse().find((c) => c.num >= 0)?.num ?? -1;
    const lastHead = [...headCh].reverse().find((c) => c.num >= 0)?.num ?? -1;
    if (lastBase >= 0 && lastHead < lastBase)
      issues.push(`末章号回退：base ${lastBase} → head ${lastHead}`);
    Object.assign(detail, {
      chaptersBase: baseCh.length,
      chaptersHead: headCh.length,
      lastBase,
      lastHead,
    });
  } else {
    const baseNums = parseSuggestionNums(baseText);
    const headNums = new Set(parseSuggestionNums(headText));
    const lost = baseNums.filter((n) => !headNums.has(n));
    if (lost.length) issues.push(`丢失建议编号：${lost.map((n) => `#${n}`).join("、")}`);
    Object.assign(detail, { suggestionsBase: baseNums.length, suggestionsHead: headNums.size });
  }
  return { path: filePath, ok: issues.length === 0, issues, ...detail };
}

/** 解析 base..head 全部提交信息中的 AppendOnly-Allow 声明（多行/多文件，逗号分隔多项）。 */
function parseAllowances(commitBodies) {
  const declared = new Map(); // path -> sum
  const malformed = [];
  const unprotected = [];
  for (const raw of String(commitBodies).split(/\r?\n/)) {
    const m = raw.trim().match(/^AppendOnly-Allow:\s*(.+)$/);
    if (!m) continue;
    for (const entry of m[1].split(",")) {
      const item = entry.trim();
      if (!item) continue;
      const em = item.match(/^(.+?)=(\d+)$/);
      if (!em) {
        malformed.push(item);
        continue;
      }
      const filePath = em[1].trim();
      if (!PROTECTED_FILES.includes(filePath)) {
        unprotected.push(filePath);
        continue;
      }
      declared.set(filePath, (declared.get(filePath) || 0) + Number(em[2]));
    }
  }
  return { declared, malformed, unprotected };
}

function git(args) {
  return execFileSync(GIT, [...GIT_OPTS, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** git show <rev>:<path>；文件在该提交中不存在返回 null（新建/删除场景由调用方处理）。 */
function gitShow(spec) {
  try {
    return git(["show", spec]);
  } catch {
    return null;
  }
}

function skip(reason) {
  if (asJson) console.log(JSON.stringify({ ok: true, skipped: true, reason }, null, 2));
  else console.log(`SKIP：${reason}`);
  process.exit(0);
}

// ---------------------------------------------------------------- self-test
function runSelfTest() {
  const ch166 = "采集内容自动化去重与质量评估";
  const bugBase3 = [
    "## 第一百六十五章、旧章A",
    "body165",
    `## 第一百六十六章、${ch166}`,
    "body166",
    "## 第一百六十七章、旧章B",
    "body167",
    "",
  ].join("\n");
  const ev = (filePath, baseText, headText, declared) =>
    evaluateFile({ path: filePath, baseText, headText, declared });

  const cases = [];
  const add = (label, filePath, baseText, headText, declared, wantFail) => {
    const r = ev(filePath, baseText, headText, declared);
    const hit = r.ok !== wantFail;
    cases.push({ label, hit, result: r });
    console.log(
      `${hit ? "OK  " : "FAIL"} ${label}（期望${wantFail ? "FAIL" : "PASS"}，实际${r.ok ? "PASS" : "FAIL"}）`
    );
    if (!hit) console.log(`     issues: ${r.issues.join(" | ") || "（无）"}`);
  };
  const BUG = "docs/BUG经验录.md";
  const SUG = "docs/ci-suggestions.md";

  // GOOD：纯追加（base 3 章 + head 4 章，0 删除行）
  add(
    "GOOD 纯追加 0 删除行",
    BUG,
    bugBase3,
    `${bugBase3}## 第一百六十八章、新章C\nbody168\n`,
    0,
    false
  );
  // GOOD：章标题重编号（166 删 1 行标题、168 加同标题行）
  add(
    "GOOD 章标题重编号 166→168",
    BUG,
    `## 第一百六十六章、${ch166}\nbody166\n`,
    `## 第一百六十八章、${ch166}\nbody166\n`,
    0,
    false
  );
  // GOOD：body 删除 1 行且 declared>=1
  add(
    "GOOD body 删 1 行且声明 1",
    BUG,
    `## 第一章、A\nline1\nline2\n`,
    `## 第一章、A\nline1\n`,
    1,
    false
  );
  // BAD：整章丢失（对应 9bea5e5 / d9c2304 / d9063f9）
  add(
    "BAD 整章丢失（采集内容自动化去重）",
    BUG,
    `## 第一百六十五章、旧章A\nbody165\n## 第一百六十六章、${ch166}\nbody166\n`,
    `## 第一百六十五章、旧章A\nbody165\n`,
    0,
    true
  );
  // BAD：body 删除 2 行且 declared=0
  add(
    "BAD body 删 2 行且声明 0",
    BUG,
    `## 第一章、A\nline1\nline2\nline3\n`,
    `## 第一章、A\nline1\n`,
    0,
    true
  );
  // BAD：declared=1 但实际删除 2 行
  add(
    "BAD 声明 1 实删 2 行",
    BUG,
    `## 第一章、A\nline1\nline2\nline3\n`,
    `## 第一章、A\nline1\n`,
    1,
    true
  );
  // BAD：ci-suggestions 丢一个 ## #67
  add(
    "BAD ci-suggestions 丢 #67",
    SUG,
    `## #66 旧建议\n正文\n## #67 append-only 守卫\n正文\n`,
    `## #66 旧建议\n正文\n`,
    0,
    true
  );
  // BAD：末章号回退（同标题重编号降号 167→166）
  add(
    "BAD 末章号回退 167→166",
    BUG,
    `## 第一百六十七章、${ch166}\nbody\n`,
    `## 第一百六十六章、${ch166}\nbody\n`,
    0,
    true
  );
  // GOOD：小节标题重编号免声明（对应 71204a7：### 166.1~166.6 → 167.x，无 trailer）
  add(
    "GOOD 小节标题重编号免声明",
    BUG,
    `## 第一百六十六章、${ch166}\n### 166.1 甲\nbody\n### 166.2 乙\nbody\n`,
    `## 第一百六十七章、${ch166}\n### 167.1 甲\nbody\n### 167.2 乙\nbody\n`,
    0,
    false
  );
  // BAD：小节标题删除且所在章标题在 head 也丢失（豁免不放过整章丢失）
  add(
    "BAD 小节删除且整章丢失",
    BUG,
    `## 第一百六十六章、${ch166}\n### 166.1 甲\nbody166\n`,
    `## 第一百六十五章、旧章A\nbody165\n`,
    0,
    true
  );

  // 纯解析函数回归（#69②）：文件头 `--- a/...` 与 hunk 内删除行 `---foo`（原文 `--foo`）、
  // `--- a/x` 必须区分：文件头不算删除行，hunk 内 `-` 开头行必须捕获并去掉单个 `-`。
  {
    const label = "PURE parseUnifiedDiffDeleted 保留 -- 开头删除行（#69②）";
    const diff = [
      "diff --git a/docs/BUG经验录.md b/docs/BUG经验录.md",
      "index 1111111..2222222 100644",
      "--- a/docs/BUG经验录.md",
      "+++ b/docs/BUG经验录.md",
      "@@ -1,2 +1,1 @@",
      "-## 第一章、A",
      "---foo",
      "@@ -9,1 +8,0 @@",
      "--- a/x",
      "",
    ].join("\n");
    const got = parseUnifiedDiffDeleted(diff);
    const want = ["## 第一章、A", "--foo", "-- a/x"];
    const hit = JSON.stringify(got) === JSON.stringify(want);
    cases.push({ label, hit, result: { got, want } });
    console.log(
      `${hit ? "OK  " : "FAIL"} ${label}（期望 ['## 第一章、A','--foo','-- a/x']，实际 ${JSON.stringify(got)}）`
    );
    if (!hit) console.log(`     got: ${JSON.stringify(got)} | want: ${JSON.stringify(want)}`);
  }
  // BAD（端到端，走 parseUnifiedDiffDeleted 删除行集合）：删 `--` 开头正文行且未声明 → FAIL
  {
    const label = "BAD 删 -- 开头正文行未声明（#69②）";
    const baseText = "## 第一章、A\nline1\n--foo\nline2\n";
    const headText = "## 第一章、A\nline1\nline2\n";
    const deleted = parseUnifiedDiffDeleted(
      [
        "diff --git a/docs/BUG经验录.md b/docs/BUG经验录.md",
        "--- a/docs/BUG经验录.md",
        "+++ b/docs/BUG经验录.md",
        "@@ -2,2 +2,1 @@",
        "---foo",
        "",
      ].join("\n")
    );
    const r = evaluateFile({ path: BUG, baseText, headText, declared: 0, deleted });
    const hit = r.ok !== true;
    cases.push({ label, hit, result: r });
    console.log(`${hit ? "OK  " : "FAIL"} ${label}（期望FAIL，实际${r.ok ? "PASS" : "FAIL"}）`);
    if (!hit)
      console.log(
        `     deleted: ${JSON.stringify(deleted)} issues: ${r.issues.join(" | ") || "（无）"}`
      );
  }
  // GOOD（#70）：阿拉伯数字章号 109 重编号为中文数字 一百八十五（仅标题行变化、标题文本不变）
  // → 视为标题豁免，非标题删除 0 → PASS
  add(
    "GOOD 章标题 109→一百八十五 重编号免声明（#70）",
    BUG,
    "## 109、T\nbody109\n",
    "## 一百八十五、T\nbody109\n",
    0,
    false
  );
  // BAD（#70）：阿拉伯数字章号整章丢失（标题文本消失）仍被规则 3 拦截
  add(
    "BAD 阿拉伯数字章号整章丢失（#70）",
    BUG,
    `## 第一百八十五章、旧章A\nbody185\n## 109、${ch166}\nbody109\n`,
    "## 第一百八十五章、旧章A\nbody185\n",
    0,
    true
  );

  const failed = cases.filter((c) => !c.hit).length;
  // 末行计数格式供 check-guards.mjs 的 parseCases 解析（「N/N 被正确捕获」）：
  // 全捕获才被判真负测；failed>0 时分子<分母，元守卫会照常判 FAIL。
  console.log(
    `SELFTEST 负向用例：${cases.length - failed}/${cases.length} 被正确捕获（cases=${cases.length} failed=${failed}）`
  );
  process.exit(failed > 0 ? 1 : 0);
}

// ---------------------------------------------------------------- main
if (selfTest) runSelfTest();

if (!baseArg)
  skip("缺少 --base 基线（CI 未注入 DIFF_BASE_SHA）；由路径白名单与文档结构门禁 fail-closed 兜底");
if (/^0+$/.test(baseArg))
  skip(`基线为全 0 SHA（${baseArg.slice(0, 7)}…）；由路径白名单与文档结构门禁 fail-closed 兜底`);
try {
  git(["rev-parse", "--verify", `${baseArg}^{commit}`]);
} catch {
  skip(`基线 ${baseArg} 无法解析为提交；由路径白名单与文档结构门禁 fail-closed 兜底`);
}
try {
  git(["rev-parse", "--verify", `${headArg}^{commit}`]);
} catch {
  console.error(`[append-only] --head ${headArg} 无法解析为提交`);
  process.exit(1);
}

const base = git(["rev-parse", baseArg]).trim();
const head = git(["rev-parse", headArg]).trim();

// 声明解析：git log 全部提交信息（execFileSync 数组参数，防注入）
const bodies = git(["log", "--format=%B", `${base}..${head}`]);
const { declared, malformed, unprotected } = parseAllowances(bodies);

const fileResults = [];
const declarationViolations = [];
for (const item of malformed) declarationViolations.push(`AppendOnly-Allow 声明格式非法：${item}`);
for (const filePath of unprotected)
  declarationViolations.push(
    `AppendOnly-Allow 声明了不受保护路径 ${filePath}（受保护清单：${PROTECTED_FILES.join("、")}）`
  );

for (const filePath of PROTECTED_FILES) {
  const headText = gitShow(`${head}:${filePath}`);
  const baseText = gitShow(`${base}:${filePath}`);
  if (baseText === null) {
    fileResults.push({ path: filePath, skipped: true, reason: "基线中不存在（新建文件），跳过" });
    continue;
  }
  const r = evaluateFile({
    path: filePath,
    baseText,
    headText: headText === null ? "" : headText,
    declared: declared.get(filePath) || 0,
    // 删除行集合以 git diff -U0 为准（本脚本判定的唯一真值源）
    deleted: gitDiffDeleted(base, head, filePath),
  });
  if (headText === null) r.issues.push(`${filePath} 在 head 中不存在（整文件删除）`);
  fileResults.push(r);
}

const ok = declarationViolations.length === 0 && fileResults.every((r) => r.skipped || r.ok);
const verdict = { ok, base, head, files: fileResults, declarationViolations };

if (asJson) {
  console.log(JSON.stringify(verdict, null, 2));
} else {
  console.log(
    `基线 ${base.slice(0, 7)}..${head.slice(0, 7)}  受保护文件 ${PROTECTED_FILES.length} 个`
  );
  for (const r of fileResults) {
    if (r.skipped) {
      console.log(`SKIP ${r.path}  ${r.reason}`);
      continue;
    }
    const issues = r.issues.length ? `；✗ ${r.issues.join("；")}` : "";
    if (r.path === "docs/BUG经验录.md") {
      console.log(
        `${r.ok ? "OK  " : "FAIL"} ${r.path}  删除 ${r.deleted} 行（非标题 ${r.nonTitle}，声明 ${r.declared}）；` +
          `章标题 ${r.chaptersBase}→${r.chaptersHead}，末章号 ${r.lastBase}→${r.lastHead}${issues}`
      );
    } else {
      console.log(
        `${r.ok ? "OK  " : "FAIL"} ${r.path}  删除 ${r.deleted} 行（非标题 ${r.nonTitle}，声明 ${r.declared}）；` +
          `建议编号 ${r.suggestionsBase}→${r.suggestionsHead}${issues}`
      );
    }
  }
  for (const v of declarationViolations) console.log(`FAIL ${v}`);
  console.log(`结果：${ok ? "PASS" : "FAIL"}`);
}
process.exit(ok ? 0 : 1);
