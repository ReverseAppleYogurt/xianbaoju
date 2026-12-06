#!/usr/bin/env node
/**
 * 放行证据门禁（release gate）—— 铁律 2/6 的机器兜底。
 *
 * 背景（2026-11-16 多 agent 扫描 B1）：verify.mjs 允许 --only=<steps>，其证据包的 ok
 * 只反映「被选中的步骤」。若有人把 --only 的证据当放行依据，就会出现
 * 「JSON 显示全绿、实际跳过了构建/冒烟/契约/E2E」的假放行。
 * 本脚本把 AGENTS.md 第 2 节 / docs/INDEX.md 第 2 节的放行四件套做成可执行检查：
 *   1. 证据包非空、可 JSON.parse（顺带防住磁盘满时的 0 字节 / 半截 JSON）
 *   2. mode === "full"（拒绝 only / quick）
 *   3. ok === true、summary.failed === 0、summary.skipped === 0
 *   4. full 模式的 16 个步骤全部存在，且每个 status=pass、exitCode=0
 *   5. environment.gitCommit 非空且等于当前 HEAD 短 SHA（本地 git 优先，
 *      仅 CI 环境才允许 GITHUB_SHA 兜底，防本地伪造锚点）
 *
 * 不在本脚本范围（职责分离，写清避免误用）：
 *   - ci.yml / docker.yml 当前提交是否都绿：CI job 内无法自证，放行判定阶段用
 *     工作区 gh-ci-status.ps1 查 GitHub Actions API（见 GIT_PUSH_PLAYBOOK.md）。
 *   - 证据包被人为篡改字段：需签名才能防，本项目暂不引入签名机制。
 *
 * 用法：
 *   node scripts/check-evidence.mjs                          # 取 artifacts/ 下最新 verify-*.json
 *   node scripts/check-evidence.mjs --file artifacts/verify-20261116-220000.json
 *   node scripts/check-evidence.mjs --expect-commit abc1234
 *
 * 退出码：0 通过；1 校验失败；2 参数/环境错误。
 */
import { execSync } from "node:child_process";
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = join(ROOT, "artifacts");

// 与 scripts/verify.mjs 的 STEPS 保持一致。verify.mjs 新增 fullOnly 步骤时必须同步这里。
const REQUIRED_STEPS = [
  "build-context",
  "constraints",
  "theme-guard",
  "theme-guard-negative",
  "prod-config",
  "format",
  "lint",
  "typecheck",
  "test",
  "build",
  "smoke",
  "contract",
  "e2e-security",
  "e2e-account",
  "e2e-theme",
  "e2e-reset-password",
];

const argv = process.argv.slice(2);
const fileArg = argv.find((a) => a.startsWith("--file="));
const expectArg = argv.find((a) => a.startsWith("--expect-commit="));

const passes = [];
const issues = [];
const ok = (m) => passes.push(m);
const bad = (m) => issues.push(m);

function headCommit() {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    // 本地放行不允许用 GITHUB_SHA 兜底：环境变量可被人为设置成任意值。
    // 只有在 GitHub Actions 里（GITHUB_ACTIONS=true）才认这个 runner 锚点。
    if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_SHA) {
      return process.env.GITHUB_SHA.slice(0, 7);
    }
    return null;
  }
}

function startsWithShort(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  return a.startsWith(b) || b.startsWith(a);
}

function latestEvidence() {
  if (!existsSync(ARTIFACTS)) return null;
  const files = readdirSync(ARTIFACTS)
    .filter((f) => /^verify-\d{8}-\d{6}\.json$/.test(f))
    .sort();
  return files.length ? join(ARTIFACTS, files[files.length - 1]) : null;
}

function main() {
  const target = fileArg ? resolve(ROOT, fileArg.slice("--file=".length)) : latestEvidence();
  if (!target) {
    console.error(
      "未找到证据包：artifacts/ 下没有 verify-YYYYMMDD-HHmmss.json，也无法用 --file 指定。"
    );
    process.exit(2);
  }
  if (!existsSync(target)) {
    console.error(`证据包不存在：${target}`);
    process.exit(2);
  }

  const size = statSync(target).size;
  if (size === 0) bad(`证据包为 0 字节：${target}（磁盘满或写盘中断，禁止放行）`);
  else ok(`证据包非空：${size} 字节`);

  let evidence = null;
  let parsed = false;
  if (size > 0) {
    try {
      evidence = JSON.parse(readFileSync(target, "utf8"));
      parsed = true;
      ok("证据包可 JSON.parse（非半截文件）");
    } catch (err) {
      bad(`证据包不是合法 JSON：${err.message}`);
    }
  }

  // 独立评审 B1（2026-11-16 二轮）：顶层若为 0/false/null/[] 等 falsy 或非对象 JSON，
  // 旧写法 `if (evidence)` 会跳过全部校验直接 exit 0 —— 必须按「非空普通对象」判定，
  // 且 steps 必须恰好是 REQUIRED_STEPS.length 项数组（多一步少一步都不放行）。
  const isPlainObject =
    evidence !== null && typeof evidence === "object" && !Array.isArray(evidence);
  if (!parsed) {
    bad("证据包未成功解析为 JSON");
  } else if (!isPlainObject) {
    bad(`证据包顶层不是 JSON 对象（实际 ${Array.isArray(evidence) ? "数组" : typeof evidence}）`);
  }

  if (isPlainObject) {
    if (evidence.mode === "full") ok("mode=full");
    else bad(`mode=${JSON.stringify(evidence.mode)}，放行要求 full（only/quick 不可作为放行证据）`);

    if (evidence.ok === true) ok("ok=true");
    else bad(`ok=${JSON.stringify(evidence.ok)}，放行要求 true`);

    const summary = evidence.summary ?? {};
    if (summary.failed === 0) ok("summary.failed=0");
    else bad(`summary.failed=${JSON.stringify(summary.failed)}，放行要求 0`);
    if (summary.skipped === 0) ok("summary.skipped=0");
    else bad(`summary.skipped=${JSON.stringify(summary.skipped)}，存在被依赖跳过步骤，不可放行`);

    const steps = Array.isArray(evidence.steps) ? evidence.steps : [];
    if (steps.length !== REQUIRED_STEPS.length) {
      bad(`步骤数不符：实际 ${steps.length}，要求恰好 ${REQUIRED_STEPS.length}（多/少都不放行）`);
    }
    const byId = new Map(steps.map((s) => [s.id, s]));
    let stepsOk = steps.length === REQUIRED_STEPS.length;
    for (const id of REQUIRED_STEPS) {
      const s = byId.get(id);
      if (!s) {
        bad(`缺少必需步骤：${id}`);
        stepsOk = false;
      } else if (s.status !== "pass" || s.exitCode !== 0) {
        bad(`步骤 ${id} 未通过：status=${s.status} exitCode=${s.exitCode}`);
        stepsOk = false;
      }
    }
    if (stepsOk) ok(`${REQUIRED_STEPS.length} 个 full 步骤齐全且全部 status=pass / exitCode=0`);

    const commit = evidence.environment?.gitCommit;
    const expected = expectArg ? expectArg.slice("--expect-commit=".length) : headCommit();
    if (!commit) bad("environment.gitCommit 缺失，证据无 commit 锚点");
    else if (!expected) bad("无法确定当前 HEAD 短 SHA（本地须在 git 仓库运行），无法核对锚点");
    else if (commit !== expected)
      bad(
        `gitCommit 锚点不一致：证据=${commit}，当前 HEAD/期望=${expected}（证据可能来自旧提交，或用 GITHUB_SHA 伪造）`
      );
    else ok(`gitCommit 锚点一致：${commit}`);

    // #41 第 2 项：起止 HEAD 双锚。并发提交会让 verify 的步骤跨两个 commit，
    // 此时 startedHead !== endedHead，证据不能证明「这批步骤跑的是同一个 commit」。
    // 旧证据包无双锚字段时按缺失处理（增强，不放宽）。
    const startedHead = evidence.environment?.startedHead;
    const endedHead = evidence.environment?.endedHead;
    if (!startedHead || !endedHead) {
      bad(
        `起止 HEAD 双锚缺失：startedHead=${JSON.stringify(startedHead)} endedHead=${JSON.stringify(endedHead)}`
      );
    } else if (startedHead !== endedHead) {
      bad(
        `起止 HEAD 不一致：started=${startedHead} ended=${endedHead}（verify 期间发生并发提交，步骤跨 commit）`
      );
    } else if (startsWithShort(commit, startedHead) || startsWithShort(startedHead, commit)) {
      ok(`起止 HEAD 双锚一致：${startedHead}`);
    } else {
      bad(`双锚与 gitCommit 不符：started=${startedHead} ended=${endedHead} gitCommit=${commit}`);
    }
  }

  console.log(`放行证据门禁：${target}`);
  for (const p of passes) console.log(`  ✔ ${p}`);
  for (const i of issues) console.log(`  ✘ ${i}`);
  if (issues.length > 0) {
    console.log(`\n结果：FAIL（${issues.length} 项不满足放行判据，禁止放行）`);
    process.exit(1);
  }
  console.log(`\n结果：PASS（仅校验证据包自身；CI/Docker 双绿仍需外部查询 GitHub Actions）`);
  process.exit(0);
}

main();
