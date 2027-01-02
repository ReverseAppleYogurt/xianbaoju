#!/usr/bin/env node
/**
 * 改动路径白名单门禁（2026-11-22）。
 *
 * 只做一件事：本次提交相对基线改动的文件，必须全部落在
 * constraints.json 的 agentPathScope.writeAllow 内，且不命中 forbidden。
 *
 * 设计取舍：
 * - 白名单只有一处真值源（constraints.json），脚本里不复制路径清单。
 * - 不猜 HEAD~1：基线由 CI 显式注入（push.before / PR base.sha）；全 0 SHA 回退根提交。
 * - 独立 CI step，不塞进 verify 的 14 步（判定逻辑改动仍需人类逐次批准）。
 * - 默认拒绝：writeAllow 缺失/为空 → exit 2（fail-closed）。
 *
 * 用法：
 *   node scripts/check-diff-scope.mjs
 *   DIFF_BASE_SHA=<sha> node scripts/check-diff-scope.mjs --json
 *   node scripts/check-diff-scope.mjs --base <sha> --out artifacts/diff-scope.json
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GIT = process.env.GIT_BIN || "git";
const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(ROOT, argv[outIdx + 1]) : null;
const baseIdx = argv.indexOf("--base");
const baseArg =
  baseIdx >= 0 && argv[baseIdx + 1] ? argv[baseIdx + 1] : process.env.DIFF_BASE_SHA || "";

function fail(message, code = 2) {
  console.error(`[diff-scope] ${message}`);
  process.exit(code);
}

// 2026-11-23：git 默认 core.quotepath=true 会把中文路径输出成八进制转义串，
// 与白名单做字符串比对必然失配（docs/BUG经验录.md 被误判越界）。在唯一出口统一关闭。
const GIT_OPTS = ["-c", "core.quotepath=false"];
function git(args, cwd = ROOT) {
  const full = [...GIT_OPTS, ...args];
  try {
    return execFileSync(GIT, full, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    fail(`git ${full.join(" ")} 失败：${err.message}`, 2);
  }
}

function normalize(glob) {
  return String(glob).replace(/^\.\//, "").replace(/\/+$/, "");
}

/** 只支持 `*` 通配；目录项靠 `路径` / `路径/子项` 的边界判断，避免 src 放行 src-fake。 */
function globToRegExp(glob) {
  const value = normalize(glob);
  if (!value.includes("*")) return null;
  const pattern = value
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`);
}

function matches(rel, patterns) {
  const path = rel.split("\\").join("/");
  for (const raw of patterns) {
    const value = normalize(raw);
    if (!value) continue;
    const re = globToRegExp(value);
    if (re ? re.test(path) : path === value || path.startsWith(`${value}/`)) return true;
  }
  return false;
}

function loadConfig() {
  try {
    return JSON.parse(readFileSync(join(ROOT, "constraints.json"), "utf8"));
  } catch (err) {
    fail(`constraints.json 不可读或不是合法 JSON：${err.message}`, 2);
  }
}

function gitShow(spec) {
  try {
    return execFileSync(GIT, ["show", spec], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null; // 基线里不存在该文件：视为首次引入，由调用方豁免
  }
}

/**
 * 取 CI 里某个命名 step / 顶层块的完整文本，逐字比对而不是关键字猜测。
 * 2026-11-24（#34）：原来只保护「改动路径白名单门禁」一个 step，其余安全接线
 * （checkout pin、verify --full、check-evidence、permissions、concurrency）可被静默改写。
 */
function namedBlock(text, marker, nextIndent = "      - name:") {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const rest = text.slice(idx);
  const next = rest.indexOf(`\n${nextIndent}`, 1);
  return (next < 0 ? rest : rest.slice(0, next)).trimEnd();
}

/** 只取 CI 里「改动路径白名单门禁」这一个 step 的完整块（保留给专门的安全模板校验）。 */
function gateBlock(text) {
  return namedBlock(text, "- name: 改动路径白名单门禁");
}

/**
 * ci.yml 安全锚点：每个必须是「整块逐字一致」，否则判须人工审批。
 * 用整块比对而非 `includes(/\bverify --full/)`，避免把判据退化成关键字猜测
 * （BUG经验录 31.2：关键字 includes 不是校验）。
 */
const CI_ANCHORS = [
  { name: "concurrency", marker: "concurrency:", next: "jobs:" },
  { name: "permissions", marker: "    permissions:", next: "    steps:" },
  { name: "checkout", marker: "- uses: actions/checkout@", next: "      - uses:" },
  {
    name: "verify-full",
    marker: "- name: 外循环验证",
    // 2026-12-10（#55 加固 PR-4）：PR-1 之后 audit steps 排在外循环之后，原泛式
    // next「下一个 - name:」会把 audit steps 与放行证据门禁注释都吞进切块，
    // 与新锚点 audit-prod / audit-full 重叠冲突。收边为具体注释文本，
    // 使切块只覆盖「外循环验证」step 本身。
    next: "      # 放行证据门禁",
  },
  {
    name: "evidence-gate",
    marker: "- name: 放行证据门禁",
    next: "      - name:",
  },
  // 2026-12-10（#55 加固 PR-4）：方案 B 落地后的三个新安全锚点，
  // deps 检测（fail-closed 语义）与两个阻断式 audit step 全部整块逐字比对。
  {
    name: "deps-detect",
    marker: "      - name: 检测依赖清单变更",
    next: "      # 构建上下文门禁",
  },
  {
    name: "audit-prod",
    marker: "      - name: 依赖漏洞审计（生产依赖）",
    next: "      - name: 依赖漏洞审计（全量，含 dev）",
  },
  {
    name: "audit-full",
    marker: "      - name: 依赖漏洞审计（全量，含 dev）",
    next: "      # 2026-12-10 方案 B（#55）",
  },
];

function ciAnchorViolations(before, after, file) {
  const out = [];
  for (const { name, marker, next } of CI_ANCHORS) {
    const b = namedBlock(before, marker, next);
    const a = namedBlock(after, marker, next);
    if (b === null || a === null) {
      out.push({ file, reason: `CI 安全锚点 ${name} 缺失（基线或当前）` });
      continue;
    }
    if (b !== a) {
      out.push({ file, reason: `CI 安全锚点 ${name} 相对基线被改动，须人工审批` });
    }
  }
  // 专门校验门禁 step：整块逐字比对 + 安全模板（禁止 --base，必须注入 DIFF_BASE_SHA）。
  const gateBefore = gateBlock(before);
  const gateAfter = gateBlock(after);
  if (!gateAfter) {
    out.push({ file, reason: "CI 门禁 step 缺失" });
  } else if (!gateBefore) {
    // 注意：不能用 /\b--base\b/ —— `-` 是非单词字符，左侧 \b 在 "--base" 前永不成立。
    // 负测「无 before：引入含 --base 的门禁接线」抓出该正则从未生效。
    if (/(?:^|\s)--base(?:\s|$|=)/.test(gateAfter) || !gateAfter.includes("DIFF_BASE_SHA:"))
      out.push({
        file,
        reason: "首次引入的门禁接线不符合安全模板（禁止 --base，必须注入 DIFF_BASE_SHA）",
      });
  } else if (gateBefore !== gateAfter) {
    out.push({ file, reason: "CI 门禁 step 相对基线被改动，须人工审批" });
  }
  return out;
}

/**
 * 基线（而非本次提交）里是否已有针对该文件的人类有效审批。
 * 从 baseConfig 取审批是防自批的关键：本次提交往 constraints.json 塞审批不会被读到，
 * 只有前序已合并进基线的审批才生效（AGENTS.md 第 6 节「审批条目先合并、判定器改动后合并」）。
 */
function approvalCovers(baseConfig, file, today) {
  const approvals = baseConfig?.agentPathScope?.trustRootApprovals;
  if (!Array.isArray(approvals)) return false;
  return approvals.some(
    (approval) =>
      approval?.approvedBy === "human" &&
      Array.isArray(approval.files) &&
      approval.files.includes(file) &&
      typeof approval.expiresAt === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(approval.expiresAt) &&
      approval.expiresAt >= today
  );
}

/**
 * 信任根不能被同一个改动自修改：策略（constraints.json）、判定器本体、CI 接线
 * 必须与基线一致，否则 PR 可以自己放宽白名单再让自己通过。
 * 基线里本来就没有这些文件时属「首次引入」，允许（否则本门禁无法落地）。
 * 例外：基线里已有未过期的人类审批条目覆盖该文件时放行（审批先于改动合并）。
 */
function trustRootViolations(base, config, writable, forbidden) {
  const out = [];
  const today = new Date().toISOString().slice(0, 10);
  let baseConfig = null;
  const baseRaw = gitShow(`${base}:constraints.json`);
  if (baseRaw !== null) {
    try {
      baseConfig = JSON.parse(baseRaw);
    } catch {
      out.push({ file: "constraints.json", reason: "基线版 constraints.json 不可解析" });
      return out;
    }
    const baseScope = baseConfig.agentPathScope ?? {};
    const baseWrite = Array.isArray(baseScope.writeAllow) ? baseScope.writeAllow : null;
    const baseForbidden = Array.isArray(baseScope.forbidden) ? baseScope.forbidden : null;

    if (baseWrite?.length) {
      const added = writable.filter((item) => !baseWrite.includes(item));
      if (added.length)
        out.push({ file: "constraints.json", reason: `writeAllow 被放宽：${added.join(", ")}` });
    }
    if (baseForbidden?.length) {
      const removed = baseForbidden.filter((item) => !forbidden.includes(item));
      if (removed.length)
        out.push({ file: "constraints.json", reason: `forbidden 被削弱：${removed.join(", ")}` });
    }
    if (JSON.stringify(baseConfig.rules) !== JSON.stringify(config.rules))
      out.push({ file: "constraints.json", reason: "rules 数组相对基线变化（只能人类改）" });
  }

  const trustFiles = [
    "scripts/check-diff-scope.mjs",
    "scripts/check-diff-scope.negative.mjs",
    // #41 A1：放行判定链上的两个脚本也纳入逐字比对，堵住「同时删减 verify 步骤
    // 并放宽 check-evidence 判定仍全绿」的信任根盲区（用户 2026-11-28 批准）。
    "scripts/verify.mjs",
    "scripts/check-evidence.mjs",
    // 2026-12-04：workflow shell 语法门禁属放行判定链，同样纳入逐字比对。
    "scripts/check-workflow-shell.mjs",
    "scripts/check-workflow-shell.negative.mjs",
    // #49/#50：CD 成功断言与它的负测、以及接线本体 cd.yml 也纳入逐字比对。
    "scripts/check-cd.mjs",
    "scripts/check-cd.negative.mjs",
    // 2026-12-07：扫描治理项，把其余放行判定器与 docker 门禁也纳入逐字比对。
    "scripts/check-constraints.mjs",
    "scripts/check-constraints.negative.mjs",
    "scripts/check-guards.mjs",
    "scripts/check-guards.negative.mjs",
    "scripts/check-docs-structure.mjs",
    "scripts/check-docs-structure.negative.mjs",
    "scripts/check-evidence.negative.mjs",
    ".github/workflows/ci.yml",
    ".github/workflows/cd.yml",
    ".github/workflows/docker.yml",
    // 2026-12-07 CD 降权：root 解包与锚点写入脚本属安全敏感入口，
    // 必须和判定器一样受审批 + 逐字比对保护，防止无审批放宽 --now 路径校验。
    "deploy/scheduled-deploy.sh",
    "deploy/anchor-sync.sh",
    // 2026-12-07 P0：sudoers 模板与安装它的 setup 脚本属权限入口，纳入逐字比对。
    "deploy/cd-sudoers.conf",
    "deploy/setup-server.sh",
    // 2026-12-10（#55 加固 PR-4）：方案 B 的两个新信任根——master/每日 audit
    // 巡检接线与经验索引生成器（经验索引门禁的判定本体），改动须人工审批。
    ".github/workflows/security-audit.yml",
    "scripts/experience-index.mjs",
    // #60（2026-12-30 人类批准 ea848d4）：审计漂移分类判定器与负测纳入逐字比对。
    "scripts/check-audit-drift.mjs",
    "scripts/check-audit-drift.negative.mjs",
    // #67（2026-12-31 人类批准）：经验文档 append-only 判定器纳入逐字比对。
    "scripts/check-experience-append-only.mjs",
    // #65（2027-01-01 人类批准 A6）：FTS 护栏判定器与负测纳入逐字比对。
    "scripts/check-scripts-fts.mjs",
    "scripts/check-scripts-fts.negative.mjs",
  ];
  for (const file of trustFiles) {
    const before = gitShow(`${base}:${file}`);
    if (before === null) continue;
    const after = readFileSync(join(ROOT, file), "utf8");
    if (before === after) continue;
    if (file.endsWith("ci.yml")) {
      // ci.yml 是执行门禁的接线本体，不走文件级审批放行（否则批准 A 时夹带 B）。
      // 五个安全锚点 + 门禁 step 安全模板全部整块逐字比对（见 CI_ANCHORS）。
      out.push(...ciAnchorViolations(before, after, file));
    } else if (!approvalCovers(baseConfig, file, today)) {
      out.push({ file, reason: "判定逻辑相对基线被改动，须人工审批" });
    }
  }
  return out;
}

const config = loadConfig();
const scope = config.agentPathScope;
const writable = scope?.writeAllow;
if (!Array.isArray(writable) || writable.length === 0)
  fail("constraints.json 缺 agentPathScope.writeAllow，拒绝放行（fail-closed）", 2);
const forbidden = Array.isArray(scope.forbidden) ? scope.forbidden : [];

const head = git(["rev-parse", "HEAD"]);
const suppliedZero = Boolean(baseArg) && /^0+$/.test(baseArg);
let base = baseArg;
if (!base || /^0+$/.test(base)) {
  base = git(["rev-list", "--max-parents=0", "HEAD"]).split(/\r?\n/)[0] || "";
  if (!base) fail("基线全 0 且无法定位根提交，拒绝放行", 2);
  if (suppliedZero && base === head)
    fail("基线全 0 且 HEAD 是根提交：无法建立可信 diff 基线，拒绝放行", 2);
}
git(["rev-parse", "--verify", `${base}^{commit}`]);
if (base === head) fail("基线等于 HEAD：空 diff 不构成有效检查，拒绝放行（禁止 --base HEAD）", 2);

const useThreeDot = process.env.GITHUB_EVENT_NAME === "pull_request";
const range = `${base}${useThreeDot ? "..." : ".."}${head}`;
const committed = git(["diff", "--name-only", range]);
const workingTree = git(["diff", "--name-only", "HEAD"]);
const files = [
  ...new Set(
    [committed, workingTree].flatMap((text) =>
      text
        ? text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : []
    )
  ),
];

const violations = trustRootViolations(base, config, writable, forbidden);
for (const file of files) {
  if (matches(file, forbidden)) {
    violations.push({ file, reason: "命中 forbidden" });
    continue;
  }
  if (!matches(file, writable)) violations.push({ file, reason: "不在 writeAllow" });
}
const ok = violations.length === 0;

const result = {
  generatedAt: new Date().toISOString(),
  base,
  head,
  range,
  files,
  violations,
  ok,
};

if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(ok ? 0 : 1);
}

console.log(`基线 ${base.slice(0, 7)}..${head.slice(0, 7)}  改动 ${files.length} 个文件`);
for (const v of violations) console.log(`  ✗ ${v.file}  ${v.reason}`);
console.log(`结果: ${files.length - violations.length}/${files.length} pass`);
process.exit(ok ? 0 : 1);
