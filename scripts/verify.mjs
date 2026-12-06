#!/usr/bin/env node
/**
 * 外循环验证入口 —— 唯一有权宣布「放行」的地方。
 *
 * 为什么要有这个脚本（核心铁律 2 / 6）：
 * 写代码的 agent 自己跑一条命令看到绿色，不构成独立验证。把「拉环境 → 逐步执行 →
 * 收集退出码/耗时/日志 → 落盘证据」固化成单一入口后，
 * 人在 CI 上跑的和 agent 在本机跑的是同一套判定，结论才可被第三方复现。
 *
 * 用法：
 *   npm run verify                 快循环：约束 + 风格 + lint + 类型 + 单测
 *   npm run verify -- --full       全量：再加 生产构建 + 冒烟 + 接口契约
 *   npm run verify -- --only=lint,test
 *
 * 产物：
 *   artifacts/verify-YYYYMMDD-HHmmss.json   结构化的每步结果（CI 以此判定）
 *   artifacts/verify-YYYYMMDD-HHmmss.log    完整日志（复现用）
 *
 * 退出码：0 全绿；1 有步骤失败；2 脚本自身/参数错误。
 */
import { randomBytes } from "node:crypto";
import { spawnSync, execSync } from "node:child_process";
import { mkdirSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = join(ROOT, "artifacts");

const argv = process.argv.slice(2);
const full = argv.includes("--full");
const onlyArg = argv.find((a) => a.startsWith("--only="));
const only = onlyArg
  ? onlyArg
      .slice("--only=".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : null;

const BASE_ENV = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };

// 同一次 verify 进程内共享的随机凭据：contract 与 e2e-security 必须用同一组值，
// 否则图片签名与 worker 令牌在两步之间对不上。不再把固定口令写进仓库或 CI 日志。
const CI_TOKEN = randomBytes(24).toString("hex");
const CI_SECRET = randomBytes(24).toString("hex");
// 找回密码 E2E 会同时启用 USER_SECRET / IMG_PROXY_SECRET；三者复用会触发
// security_config_incomplete critical，必须各自随机但同一次 verify 进程内共享。
const CI_USER_SECRET = randomBytes(24).toString("hex");
const CI_IMG_PROXY_SECRET = randomBytes(24).toString("hex");

// 写盘前抹掉本次凭据与一次性后台口令：artifacts 会被上传/留档，
// 不能让证据包本身成为长期有效的口令来源。
function scrub(text) {
  return String(text)
    .split(CI_TOKEN)
    .join("[redacted]")
    .split(CI_SECRET)
    .join("[redacted]")
    .split(CI_USER_SECRET)
    .join("[redacted]")
    .split(CI_IMG_PROXY_SECRET)
    .join("[redacted]")
    .replace(/一次性后台密码：\S+/g, "一次性后台密码：[redacted]");
}

const STEPS = [
  {
    id: "build-context",
    label: "构建上下文密钥门禁",
    command: "node scripts/check-build-context.mjs",
    timeoutMs: 120_000,
  },
  {
    id: "constraints",
    label: "约束扫描",
    command: "node scripts/check-constraints.mjs --out artifacts/constraints.json",
    timeoutMs: 120_000,
  },
  {
    // 2026-11-13 用户批复：主题 / 上班模式「状态分叉 + 无 JS 脱困」复发两次，
    // 把「退出入口必须有服务端兜底、CSS 必须单一真值、E2E 必须覆盖 JS 禁用」
    // 变成每次 verify 都会跑的只读检查，而不只写在经验录里。
    id: "theme-guard",
    label: "主题 / 上班模式护栏（只读巡检）",
    command: "node scripts/check-theme-guard.mjs",
    timeoutMs: 60_000,
  },
  {
    // 结构断言必须配负向用例，否则「字符串在就绿」抓不住真实回归。
    // 脚本只操作 os.tmpdir() 下的影子仓库副本，不修改仓库文件。
    id: "theme-guard-negative",
    label: "主题护栏负向用例（破坏必须被抓到）",
    command: "node scripts/check-theme-guard.negative.mjs",
    timeoutMs: 60_000,
  },
  {
    // 2026-11-11 线上故障复盘：E2E 关掉 Trusted Types、生产模板却留空，加上 nginx 页面
    // 路由继承 10r/s，CI 全绿但线上点一下链接就崩。这条把「生产必须怎么配」变成硬门禁。
    id: "prod-config",
    label: "生产配置一致性（CSP TT / 页面路由限流）",
    command: "node scripts/check-prod-config.mjs",
    timeoutMs: 60_000,
  },
  { id: "format", label: "代码风格", command: "npm run format:check", timeoutMs: 120_000 },
  { id: "lint", label: "ESLint", command: "npm run lint", timeoutMs: 300_000 },
  { id: "typecheck", label: "类型检查", command: "npm run typecheck", timeoutMs: 300_000 },
  { id: "test", label: "单元测试", command: "npm test", timeoutMs: 300_000 },
  { id: "build", label: "生产构建", command: "npm run build", timeoutMs: 900_000, fullOnly: true },
  {
    id: "smoke",
    label: "冒烟测试（起生产服务打关键路由）",
    command: "npm run smoke",
    timeoutMs: 300_000,
    fullOnly: true,
    dependsOn: "build",
    env: { SEED_DEMO: "1" },
  },
  {
    id: "contract",
    label: "接口契约（OpenAPI + Ajv）",
    command: "npm run test:contract",
    timeoutMs: 300_000,
    fullOnly: true,
    // 契约测试用 next start 起生产服务，必须有 .next 构建；单独跑 test:contract 会
    // 因无构建在 before hook 挂住（30s 超时），--full 下 build 步骤先行才掩盖此问题。
    // 与 smoke/e2e 一样声明 dependsOn，保证独立执行 contract 也有构建。
    dependsOn: "build",
    // 生产模式没有 dev-local-only 兜底：必须给测试进程和被它 spawn 的服务同一枚令牌，
    // 否则 /api/scheduler 恒 401，干净 CI runner 上契约测试必红。
    // 随机凭据在同一 verify 进程内生成一次：契约 / E2E 的令牌与图片签名始终对齐，
    // 且不在仓库、CI 日志或 artifacts 里留下可复用的固定口令
    env: { WORKER_TOKEN: CI_TOKEN, ADMIN_SECRET: CI_SECRET },
  },
  {
    id: "e2e-security",
    label: "浏览器层 XSS 回归（独立 3200 端口）",
    command: "npm run e2e -- e2e/security.spec.ts",
    timeoutMs: 420_000,
    fullOnly: true,
    dependsOn: "build",
    // 与 contract step 共享同一次运行的随机凭据，避免跨步签名口径不一致
    env: { WORKER_TOKEN: CI_TOKEN, ADMIN_SECRET: CI_SECRET },
  },
  {
    // 2026-11-26 用户批准：把登录/评论/算术验证码 E2E 纳入 --full，
    // 堵住「单测与契约全绿但浏览器表单链路坏掉」的覆盖缺口。独占 3202 端口。
    id: "e2e-account",
    label: "登录 / 评论 / 验证码回归（独立 3202 端口）",
    command: "npm run e2e -- e2e/auth.spec.ts e2e/comment-form.spec.ts e2e/math-captcha.spec.ts",
    timeoutMs: 600_000,
    fullOnly: true,
    dependsOn: "build",
    env: { WORKER_TOKEN: CI_TOKEN, ADMIN_SECRET: CI_SECRET, E2E_PORT: "3202" },
  },
  {
    // 2026-11-13 用户批复：把主题 / 上班模式 E2E 纳入 --full，堵住
    // 「CI 全绿但用户点了上班模式出不来」的覆盖缺口。独占 3201 端口，
    // 与 e2e-security 的 3200 彻底解耦，不依赖「串行刚好没抢到」。
    id: "e2e-theme",
    label: "主题 / 上班模式回归（正常站点外观 / JS 禁用 / 脱困兜底）",
    command: "npm run e2e -- e2e/theme-robustness.spec.ts e2e/theme.spec.ts",
    timeoutMs: 420_000,
    fullOnly: true,
    dependsOn: "build",
    env: { WORKER_TOKEN: CI_TOKEN, ADMIN_SECRET: CI_SECRET, E2E_PORT: "3201" },
  },
  {
    // 2026-12-07 用户批准：把找回密码 E2E 纳入 --full。独占 3203 端口，
    // 与 security(3200)/theme(3201)/account(3202) 彻底隔离。
    id: "e2e-reset-password",
    label: "找回密码回归（验证码用途隔离 / 重置后会话吊销）",
    command: "npm run e2e -- e2e/reset-password.spec.ts",
    timeoutMs: 420_000,
    fullOnly: true,
    dependsOn: "build",
    env: {
      WORKER_TOKEN: CI_TOKEN,
      ADMIN_SECRET: CI_SECRET,
      USER_SECRET: CI_USER_SECRET,
      IMG_PROXY_SECRET: CI_IMG_PROXY_SECRET,
      TRUST_PROXY: "nginx",
      E2E_PORT: "3203",
    },
  },
];

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function gitCommit() {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    // GitHub Actions 上 git 可能因 safe.directory 未配置而抛错；
    // GITHUB_SHA 是 runner 侧给出的同一锚点，兜底后证据包仍带 commit 字段。
    return process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : null;
  }
}

function tail(text, lines = 40) {
  const all = text.trimEnd().split(/\r?\n/);
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

function main() {
  const selected = STEPS.filter((s) => (only ? only.includes(s.id) : full ? true : !s.fullOnly));
  if (selected.length === 0) {
    console.error(`没有匹配的步骤。可选：${STEPS.map((s) => s.id).join(", ")}`);
    process.exit(2);
  }

  const startedAt = new Date();
  // #41 第 2 项：起止 HEAD 双锚。开头与结尾各取一次，并发提交时两值不同，
  // check-evidence.mjs 会据此拒绝放行（证明这批步骤并非全部跑在同一个 commit 上）。
  const startedHead = gitCommit();
  const stamp = timestamp();
  const jsonPath = join(ARTIFACTS, `verify-${stamp}.json`);
  const logPath = join(ARTIFACTS, `verify-${stamp}.log`);
  mkdirSync(ARTIFACTS, { recursive: true });

  const results = [];
  const logParts = [];
  const statusById = new Map();

  console.log(
    `外循环验证  模式：${full ? "full" : only ? `only(${only.join(",")})` : "quick"}  步骤：${selected.length}`
  );
  console.log(`Node ${process.version}  ${process.platform}  项目 ${ROOT}`);
  if (!gitCommit())
    console.log("注意：当前目录不是 git 仓库，本次证据缺少 commit 锚点（信任阶梯无法升级）。");
  console.log("");

  for (let i = 0; i < selected.length; i += 1) {
    const step = selected[i];
    const index = `[${i + 1}/${selected.length}]`;

    const dep = step.dependsOn ? statusById.get(step.dependsOn) : null;
    if (step.dependsOn && dep !== "pass") {
      const skipped = {
        id: step.id,
        label: step.label,
        command: step.command,
        status: "skipped",
        exitCode: null,
        durationMs: 0,
        reason: `依赖 ${step.dependsOn} 未通过`,
        tail: "",
      };
      results.push(skipped);
      statusById.set(step.id, "skipped");
      console.log(`${index} - ${step.label}  跳过（依赖 ${step.dependsOn} 未通过）`);
      continue;
    }

    console.log(`${index} ▶ ${step.label}  $ ${step.command}`);
    const t0 = Date.now();
    const r = spawnSync(step.command, {
      cwd: ROOT,
      shell: true,
      encoding: "utf8",
      timeout: step.timeoutMs,
      env: { ...BASE_ENV, ...(step.env ?? {}) },
      maxBuffer: 64 * 1024 * 1024,
    });
    const durationMs = Date.now() - t0;
    const exitCode = r.status === null ? -1 : r.status;
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const status = exitCode === 0 ? "pass" : "fail";

    results.push({
      id: step.id,
      label: step.label,
      command: step.command,
      status,
      exitCode,
      durationMs,
      tail: tail(scrub(output)),
    });
    statusById.set(step.id, status);

    logParts.push(
      `===== ${step.id} | ${step.label} | ${status} | exit=${exitCode} | ${durationMs}ms =====\n${scrub(output)}`
    );

    const mark = status === "pass" ? "✔" : "✘";
    console.log(
      `${index} ${mark} ${step.label}  exit=${exitCode}  ${(durationMs / 1000).toFixed(1)}s`
    );
    if (status === "fail") {
      console.log("  ---- 输出尾部 ----");
      for (const line of tail(scrub(output), 25).split(/\r?\n/)) console.log(`  ${line}`);
      console.log("  ------------------");
    }
    console.log("");
  }

  const failed = results.filter((r) => r.status === "fail");
  const ok = failed.length === 0;
  const finishedAt = new Date();

  const evidence = {
    generatedAt: finishedAt.toISOString(),
    startedAt: startedAt.toISOString(),
    durationMs: finishedAt - startedAt,
    mode: full ? "full" : only ? "only" : "quick",
    ok,
    stage: "见 constraints.json trustLadder.stage",
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      gitCommit: gitCommit(),
      // #41 第 2 项：起止双锚，保留 gitCommit 兼容既有门禁与下游消费者。
      startedHead,
      endedHead: gitCommit(),
      cwd: ROOT,
    },
    summary: {
      total: results.length,
      passed: results.filter((r) => r.status === "pass").length,
      failed: failed.length,
      skipped: results.filter((r) => r.status === "skipped").length,
    },
    steps: results,
  };

  writeFileSync(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");

  // 2026-11-16 扫描 M6：写盘后立即回读校验，防磁盘满时写出 0 字节/半截 JSON 却仍 exit 0。
  // 已有 artifacts 中确实出现过写空的事故（docs/INDEX.md 记录），CI 的 if-no-files-found
  // 只判存在、不判非空，所以这里必须自检。
  try {
    const written = statSync(jsonPath).size;
    if (written === 0) throw new Error("证据包写盘为 0 字节");
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    if (parsed.mode !== evidence.mode || !Array.isArray(parsed.steps)) {
      throw new Error("证据包回读结构不一致");
    }
  } catch (err) {
    console.error(`证据包自检失败：${err.message}。本次结果不可作为放行证据。`);
    process.exit(1);
  }

  writeFileSync(
    logPath,
    [
      `外循环验证 ${finishedAt.toISOString()}  模式=${evidence.mode}  结果=${ok ? "PASS" : "FAIL"}`,
      `node=${process.version} platform=${process.platform}-${process.arch} commit=${evidence.environment.gitCommit ?? "none"}`,
      "",
      ...logParts,
      "",
      "===== 摘要 =====",
      ...results.map(
        (r) =>
          `${r.status.padEnd(7)} ${r.id.padEnd(12)} exit=${String(r.exitCode ?? "-").padStart(4)} ${String(r.durationMs).padStart(6)}ms  ${r.label}`
      ),
    ].join("\n"),
    "utf8"
  );

  console.log("===== 摘要 =====");
  for (const r of results) {
    console.log(
      `${r.status === "pass" ? "✔" : r.status === "skip" || r.status === "skipped" ? "-" : "✘"} ${r.id.padEnd(12)} exit=${String(r.exitCode ?? "-").padStart(4)}  ${r.label}`
    );
  }
  console.log("");
  console.log(`结果：${ok ? "PASS" : "FAIL"}`);
  console.log(`证据：artifacts/verify-${stamp}.json`);
  console.log(`日志：artifacts/verify-${stamp}.log`);
  if (!ok) {
    console.log("");
    console.log("失败步骤的真因在日志里，不要从头重跑；先读 tail 再改。");
  }

  process.exit(ok ? 0 : 1);
}

main();
