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

/** 只取 CI 里「改动路径白名单门禁」这一个 step 的完整块，逐字比对而不是关键字猜测。 */
function gateBlock(text) {
  const marker = "- name: 改动路径白名单门禁";
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const rest = text.slice(idx);
  const next = rest.indexOf("\n      - name:", 1);
  return (next < 0 ? rest : rest.slice(0, next)).trimEnd();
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
    ".github/workflows/ci.yml",
  ];
  for (const file of trustFiles) {
    const before = gitShow(`${base}:${file}`);
    if (before === null) continue;
    const after = readFileSync(join(ROOT, file), "utf8");
    if (before === after) continue;
    if (file.endsWith("ci.yml")) {
      const beforeBlock = gateBlock(before);
      const afterBlock = gateBlock(after);
      if (!afterBlock) {
        out.push({ file, reason: "CI 门禁 step 缺失" });
      } else if (beforeBlock && beforeBlock !== afterBlock) {
        out.push({ file, reason: "CI 门禁 step 相对基线被改动，须人工审批" });
      } else if (
        !beforeBlock &&
        (/\b--base\b/.test(afterBlock) || !afterBlock.includes("DIFF_BASE_SHA:"))
      ) {
        out.push({
          file,
          reason: "首次引入的门禁接线不符合安全模板（禁止 --base，必须注入 DIFF_BASE_SHA）",
        });
      }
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
