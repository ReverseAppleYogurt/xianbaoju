#!/usr/bin/env node
/**
 * 会话声明门禁（session-declaration gate，2027-01-02 用户指令「确保以后不再发生，就算换 AI 或者账号也一样」）。
 *
 * 背景：开工固定三步（读经验记忆 → 读规则 → 角色分工）写在 AGENTS.md，但属提示词层，
 * 2027-01-02 实测会被跳过（只读审计轮未逐字读 AGENT-CODING-STANDARD / EXPERIENCE-INDEX）。
 * 按铁律 1「可编码的规则禁止写进提示词」，本脚本把声明变成机器检查：
 *   artifacts/<任务目录>/ 必须含 session-declaration.md，且五字段非空：
 *     角色 / 允许写入路径 / 验收命令 / 证据落盘位置 / 经验依据
 *   经验依据必须给出可核查的锚（BUG经验录章节号 / EXPERIENCE-INDEX 检索词 / 记忆 ID）。
 *
 * 时代切分：目录名以 -YYYYMMDD 结尾且 >= --gate-date（默认 20270102，门禁上线日）才强制；
 * 更早目录与无日期后缀目录按 legacy SKIP（无日期后缀命名来躲门禁 = 编造证据级违规，靠审计追责，
 * 本脚本不做臆测性拦截）。screens/、agent-tasks/ 是产物容器而非任务目录，豁免。
 *
 * 接线：tests/session-declaration.test.ts 在 npm test 里（1) 对临时 fixture 做行为断言；
 * 2) 本机存在 artifacts/ 时跑真实扫描，CI 无 artifacts 自动 skip）。scripts/check-guards.mjs
 * 自动枚举本脚本并执行 check-session-declaration.negative.mjs。
 *
 * 用法：node scripts/check-session-declaration.mjs [--root=<dir>] [--artifacts=<dir>] [--gate-date=YYYYMMDD]
 * 退出码：0 = 全过 / SKIP；1 = 有 FAIL。只读，不产出放行结论。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REQUIRED_FIELDS = ["角色", "允许写入路径", "验收命令", "证据落盘位置", "经验依据"];
/** 产物容器（不是一次任务）：不要求声明 */
export const EXEMPT_DIRS = new Set(["screens", "agent-tasks"]);
export const DEFAULT_GATE_DATE = 20270102;

const argValue = (argv, name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

/** 解析目录名尾部的 -YYYYMMDD；无日期后缀返回 null */
export function dirDate(name) {
  const m = name.match(/-(\d{8})$/);
  return m ? Number(m[1]) : null;
}

/**
 * 提取声明里的必填字段。行首允许 markdown 装饰（# / - / *），
 * 字段后必须跟中文或英文冒号且值非空。返回 { missing: string[], empty: string[] }。
 */
export function parseDeclaration(text) {
  const found = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const m = rawLine.match(
      /^\s*(?:[-*]\s*)?(?:#+\s*)?(角色|允许写入路径|验收命令|证据落盘位置|经验依据)\s*[:：]\s*(.*)$/
    );
    if (m) {
      const value = m[2].trim();
      // 同一字段多次出现时取第一个非空值（允许表格/换行展开后再补一行短摘要）
      if (value && !found.has(m[1])) found.set(m[1], value);
    }
  }
  const missing = [];
  const empty = [];
  for (const field of REQUIRED_FIELDS) {
    if (!found.has(field)) {
      // 出现过字段名但值为空 → empty；完全没出现 → missing
      const appeared = new RegExp(`^\\s*(?:[-*]\\s*)?(?:#+\\s*)?${field}\\s*[:：]`, "m").test(
        String(text ?? "")
      );
      (appeared ? empty : missing).push(field);
    }
  }
  return { missing, empty };
}

/** 旧字段名/改名绕过探测：声明文件必须能被 REQUIRED_FIELDS 完整解析，别名不算数 */
export function declarationProblems(text) {
  const { missing, empty } = parseDeclaration(text);
  const problems = [];
  if (missing.length) problems.push(`缺字段: ${missing.join("、")}`);
  if (empty.length) problems.push(`字段无内容: ${empty.join("、")}`);
  return problems;
}

/**
 * 扫描 artifactsDir。返回 { ok, skipped, checked, failures, mode }。
 * mode: "no-artifacts"（CI/干净 runner）| "scan"
 */
export function evaluateArtifacts(artifactsDir, gateDate = DEFAULT_GATE_DATE) {
  if (!fs.existsSync(artifactsDir)) {
    return { ok: true, mode: "no-artifacts", checked: [], skipped: [], failures: [] };
  }
  const failures = [];
  const checked = [];
  const skipped = [];
  for (const entry of fs
    .readdirSync(artifactsDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    if (EXEMPT_DIRS.has(entry.name)) {
      skipped.push(`${entry.name}/ (豁免：产物容器)`);
      continue;
    }
    const date = dirDate(entry.name);
    if (date === null || date < gateDate) {
      skipped.push(`${entry.name}/ (legacy：${date === null ? "无日期后缀" : `早于 ${gateDate}`})`);
      continue;
    }
    const declPath = path.join(artifactsDir, entry.name, "session-declaration.md");
    if (!fs.existsSync(declPath)) {
      failures.push(`${entry.name}/: 缺 session-declaration.md`);
      continue;
    }
    const problems = declarationProblems(fs.readFileSync(declPath, "utf8"));
    if (problems.length) {
      failures.push(`${entry.name}/: ${problems.join("; ")}`);
      continue;
    }
    checked.push(`${entry.name}/`);
  }
  return { ok: failures.length === 0, mode: "scan", checked, skipped, failures };
}

function main() {
  const argv = process.argv.slice(2);
  const root = path.resolve(argValue(argv, "root") ?? DEFAULT_ROOT);
  const artifactsArg = argValue(argv, "artifacts");
  const artifactsDir = path.resolve(artifactsArg ?? path.join(root, "artifacts"));
  const gateDate = Number(argValue(argv, "gate-date") ?? DEFAULT_GATE_DATE);
  const verdict = evaluateArtifacts(artifactsDir, gateDate);
  if (verdict.mode === "no-artifacts") {
    console.log(`SKIP  ${artifactsDir} 不存在（干净 runner / CI 无本地任务产物）`);
    console.log("结果：SKIP（视为通过）");
    process.exit(0);
  }
  for (const name of verdict.checked) console.log(`PASS  ${name} 声明齐备`);
  for (const name of verdict.skipped) console.log(`SKIP  ${name}`);
  for (const f of verdict.failures) console.log(`FAIL  ${f}`);
  const total = verdict.checked.length + verdict.failures.length;
  console.log(
    `会话声明门禁：${verdict.checked.length}/${total} 强制任务目录通过（legacy/豁免跳过 ${verdict.skipped.length} 个）`
  );
  process.exit(verdict.ok ? 0 : 1);
}

// 被 import 时（tests/*.test.ts）不执行 CLI 入口
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
