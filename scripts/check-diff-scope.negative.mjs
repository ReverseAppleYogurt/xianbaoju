import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(here, "check-diff-scope.mjs");
const CONFIG = path.join(here, "..", "constraints.json");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "diffscopeneg-"));
const gitExe = process.env.GIT_BIN || "git";
// #69①（A1）：审批夹具的 expiresAt 不能写死年份，否则跨年后过期会让正向用例假红（2028 复发全红）。
// 按当前 UTC 年 +1 动态生成未来日期，保持「未过期审批」语义不变。
const NEXT_YEAR = new Date().getUTCFullYear() + 1;
const FUTURE_END = `${NEXT_YEAR}-12-31`;
const FUTURE_MID = `${NEXT_YEAR}-06-30`;
let pass = 0;
let total = 0;

function sh(args, cwd) {
  const r = spawnSync(gitExe, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function scaffold(name, opts = {}) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, ".github", "workflows"), { recursive: true });
  fs.copyFileSync(CHECKER, path.join(d, "scripts", "check-diff-scope.mjs"));
  // #41 A1：verify.mjs / check-evidence.mjs 也进了 trustFiles，夹具必须有这两份文件，
  // 否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，负测形同虚设。
  fs.copyFileSync(path.join(here, "verify.mjs"), path.join(d, "scripts", "verify.mjs"));
  fs.copyFileSync(
    path.join(here, "check-evidence.mjs"),
    path.join(d, "scripts", "check-evidence.mjs")
  );
  // #49/#50：check-cd 与其负测、cd.yml 也进了 trustFiles，夹具必须有这三份，
  // 否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，负测形同虚设。
  fs.copyFileSync(path.join(here, "check-cd.mjs"), path.join(d, "scripts", "check-cd.mjs"));
  fs.copyFileSync(
    path.join(here, "check-cd.negative.mjs"),
    path.join(d, "scripts", "check-cd.negative.mjs")
  );
  fs.copyFileSync(
    path.join(here, "..", ".github", "workflows", "cd.yml"),
    path.join(d, ".github", "workflows", "cd.yml")
  );
  // 2026-12-07：新增信任根必须在夹具中存在，否则 gitShow(base:file) 返回 null 会跳过负测。
  for (const file of [
    "check-constraints.mjs",
    "check-constraints.negative.mjs",
    "check-guards.mjs",
    "check-guards.negative.mjs",
    "check-docs-structure.mjs",
    "check-docs-structure.negative.mjs",
    "check-evidence.negative.mjs",
  ]) {
    fs.copyFileSync(path.join(here, file), path.join(d, "scripts", file));
  }
  fs.copyFileSync(
    path.join(here, "..", ".github", "workflows", "docker.yml"),
    path.join(d, ".github", "workflows", "docker.yml")
  );
  // #55 加固 PR-4：security-audit.yml 与 experience-index.mjs 进入 trustFiles，
  // 夹具必须有这两份，否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，
  // 负测形同虚设。直接复制仓库现网版本，保证夹具「未改动时」正向用例可通过。
  fs.copyFileSync(
    path.join(here, "..", ".github", "workflows", "security-audit.yml"),
    path.join(d, ".github", "workflows", "security-audit.yml")
  );
  fs.copyFileSync(
    path.join(here, "experience-index.mjs"),
    path.join(d, "scripts", "experience-index.mjs")
  );
  // #60（2026-12-30）：check-audit-drift 判定器与负测进入 trustFiles，夹具同样必须存在。
  fs.copyFileSync(
    path.join(here, "check-audit-drift.mjs"),
    path.join(d, "scripts", "check-audit-drift.mjs")
  );
  fs.copyFileSync(
    path.join(here, "check-audit-drift.negative.mjs"),
    path.join(d, "scripts", "check-audit-drift.negative.mjs")
  );
  // #67（2026-12-31）：check-experience-append-only.mjs 进入 trustFiles，夹具同样必须存在，
  // 否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，负测形同虚设。
  fs.copyFileSync(
    path.join(here, "check-experience-append-only.mjs"),
    path.join(d, "scripts", "check-experience-append-only.mjs")
  );
  // #65（A6）：check-scripts-fts 判定器与负测进入 trustFiles，夹具同样必须存在，
  // 否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，负测形同虚设。
  fs.copyFileSync(
    path.join(here, "check-scripts-fts.mjs"),
    path.join(d, "scripts", "check-scripts-fts.mjs")
  );
  fs.copyFileSync(
    path.join(here, "check-scripts-fts.negative.mjs"),
    path.join(d, "scripts", "check-scripts-fts.negative.mjs")
  );
  // 2026-12-07：deploy 脚本进入 trustFiles，夹具必须有，否则 gitShow(base:file) 返回 null 会跳过负测。
  fs.mkdirSync(path.join(d, "deploy"), { recursive: true });
  fs.copyFileSync(
    path.join(here, "..", "deploy", "scheduled-deploy.sh"),
    path.join(d, "deploy", "scheduled-deploy.sh")
  );
  fs.copyFileSync(
    path.join(here, "..", "deploy", "anchor-sync.sh"),
    path.join(d, "deploy", "anchor-sync.sh")
  );
  // 2026-12-07 P0：新增 sudoers 模板与安装脚本也必须在夹具中存在，
  // 否则 gitShow(base:file) 返回 null 会被判定器 continue 跳过，负测形同虚设。
  fs.copyFileSync(
    path.join(here, "..", "deploy", "cd-sudoers.conf"),
    path.join(d, "deploy", "cd-sudoers.conf")
  );
  fs.copyFileSync(
    path.join(here, "..", "deploy", "setup-server.sh"),
    path.join(d, "deploy", "setup-server.sh")
  );
  // 审批条目来自真实 constraints.json。需要构造「基线无审批」场景时在此裁掉，
  // 用来验证防自批：同一次提交里加审批不能让判定器改动放行。
  const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  if (opts.noApproval && cfg.agentPathScope) delete cfg.agentPathScope.trustRootApprovals;
  if (opts.approval) cfg.agentPathScope.trustRootApprovals = opts.approval;
  fs.writeFileSync(path.join(d, "constraints.json"), `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  fs.copyFileSync(
    path.join(here, "..", ".github", "workflows", "ci.yml"),
    path.join(d, ".github", "workflows", "ci.yml")
  );
  sh(["init", "-q"], d);
  sh(["config", "user.email", "test@example.invalid"], d);
  sh(["config", "user.name", "test"], d);
  return d;
}

function runCase(label, mutate, wantExit, wantFile, opts = {}) {
  total++;
  const d = scaffold(`case-${total}`, opts);
  fs.writeFileSync(path.join(d, "README.md"), "base\n", "utf8");
  sh(["add", "."], d);
  sh(["commit", "-q", "-m", "base"], d);
  const base = sh(["rev-parse", "HEAD"], d);
  mutate(d);
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "change"], d);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--base", base, "--json"],
    { cwd: d, encoding: "utf8", env: { ...process.env, DIFF_BASE_SHA: "" } }
  );
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hit =
    r.status === wantExit &&
    (wantExit === 2
      ? true
      : wantFile
        ? verdict?.violations?.some((v) => v.file === wantFile)
        : verdict?.ok === true);
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

runCase(
  "白名单内改动 src/a.ts 放行",
  (d) => {
    fs.mkdirSync(path.join(d, "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "src", "a.ts"), "export const a = 1;\n", "utf8");
  },
  0
);

runCase(
  "forbidden 的 .env.local 被抓",
  (d) => fs.writeFileSync(path.join(d, ".env.local"), "SECRET=x\n", "utf8"),
  1,
  ".env.local"
);

runCase(
  "目录前缀边界：src-fake 不被 src 放行",
  (d) => {
    fs.mkdirSync(path.join(d, "src-fake"), { recursive: true });
    fs.writeFileSync(path.join(d, "src-fake", "a.ts"), "x\n", "utf8");
  },
  1,
  "src-fake/a.ts"
);

runCase(
  "未列出的根目录新文件被拒（默认拒绝）",
  (d) => fs.writeFileSync(path.join(d, "mystery-file.md"), "x\n", "utf8"),
  1,
  "mystery-file.md"
);

total++;
{
  const d = scaffold(`case-${total}`);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--json"],
    {
      cwd: d,
      encoding: "utf8",
      env: { ...process.env, DIFF_BASE_SHA: "" },
    }
  );
  const hit = r.status === 2;
  console.log(`${hit ? "PASS" : "FAIL"} 无 HEAD 时 fail-closed (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

runCase(
  "同提交放宽 writeAllow 被信任根校验抓住",
  (d) => {
    const cfgPath = path.join(d, "constraints.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.agentPathScope.writeAllow.push("evil-path");
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  },
  1,
  "constraints.json"
);

total++;
{
  const d = scaffold(`case-${total}`);
  fs.writeFileSync(path.join(d, "README.md"), "only commit\n", "utf8");
  sh(["add", "."], d);
  sh(["commit", "-q", "-m", "initial"], d);
  const r = spawnSync(
    process.execPath,
    [
      path.join(d, "scripts", "check-diff-scope.mjs"),
      "--base",
      "0000000000000000000000000000000000000000",
      "--json",
    ],
    { cwd: d, encoding: "utf8", env: { ...process.env, DIFF_BASE_SHA: "" } }
  );
  const hit = r.status === 2;
  console.log(`${hit ? "PASS" : "FAIL"} 全 0 基线且单提交时 fail-closed (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

runCase(
  "CI 门禁 step 被改成 --base HEAD 时被抓",
  (d) => {
    const p = path.join(d, ".github", "workflows", "ci.yml");
    const source = fs.readFileSync(p, "utf8");
    fs.writeFileSync(
      p,
      source.replace(
        "node scripts/check-diff-scope.mjs --out artifacts/diff-scope.json",
        "node scripts/check-diff-scope.mjs --base HEAD --out artifacts/diff-scope.json"
      ),
      "utf8"
    );
  },
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "判定器本体被改且基线无审批时被抓",
  (d) => {
    const p = path.join(d, "scripts", "check-diff-scope.mjs");
    fs.appendFileSync(p, "\n// injected change\n", "utf8");
  },
  1,
  "scripts/check-diff-scope.mjs",
  { noApproval: true }
);

// 2026-12-07：deploy 执行脚本进入 trustFiles 后，无审批改动必须被抓；有审批改动必须放行。
runCase(
  "deploy/scheduled-deploy.sh 无审批改动被抓",
  (d) =>
    fs.appendFileSync(
      path.join(d, "deploy", "scheduled-deploy.sh"),
      "\n# injected queue guard change\n",
      "utf8"
    ),
  1,
  "deploy/scheduled-deploy.sh",
  { noApproval: true }
);

runCase(
  "deploy/anchor-sync.sh 无审批改动被抓",
  (d) =>
    fs.appendFileSync(
      path.join(d, "deploy", "anchor-sync.sh"),
      "\n# injected anchor change\n",
      "utf8"
    ),
  1,
  "deploy/anchor-sync.sh",
  { noApproval: true }
);

runCase(
  "deploy/cd-sudoers.conf 无审批改动被抓",
  (d) =>
    fs.appendFileSync(
      path.join(d, "deploy", "cd-sudoers.conf"),
      "\n# injected sudoers wildcard\n",
      "utf8"
    ),
  1,
  "deploy/cd-sudoers.conf",
  { noApproval: true }
);

runCase(
  "deploy/setup-server.sh 无审批改动被抓",
  (d) =>
    fs.appendFileSync(
      path.join(d, "deploy", "setup-server.sh"),
      "\n# injected sudoers install change\n",
      "utf8"
    ),
  1,
  "deploy/setup-server.sh",
  { noApproval: true }
);

runCase(
  "受审批覆盖的 deploy 脚本改动放行",
  (d) =>
    fs.appendFileSync(
      path.join(d, "deploy", "scheduled-deploy.sh"),
      "\n# pre-approved guard change\n",
      "utf8"
    ),
  0,
  null,
  {
    approval: [
      {
        files: ["deploy/scheduled-deploy.sh", "deploy/anchor-sync.sh"],
        approvedBy: "human",
        approvedAt: "2026-12-07",
        expiresAt: FUTURE_END,
      },
    ],
  }
);

// 2026-11-23 quotepath 修复的成对负测：中文名在白名单内放行、不在白名单内仍抓。
runCase(
  "中文文件名在 writeAllow 内放行（docs 白名单）",
  (d) => {
    fs.mkdirSync(path.join(d, "docs"), { recursive: true });
    fs.writeFileSync(path.join(d, "docs", "经验录.md"), "x\n", "utf8");
  },
  0
);

runCase(
  "中文目录名不在 writeAllow 内仍被抓",
  (d) => {
    fs.mkdirSync(path.join(d, "未授权目录"), { recursive: true });
    fs.writeFileSync(path.join(d, "未授权目录", "x.md"), "x\n", "utf8");
  },
  1,
  "未授权目录/x.md"
);

// 审批防自批：审批只存在于 HEAD、基线没有时，判定器改动仍须被抓。
{
  total++;
  const d = scaffold(`case-${total}`, { noApproval: true });
  fs.writeFileSync(path.join(d, "README.md"), "base\n", "utf8");
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "base"], d);
  const base = sh(["rev-parse", "HEAD"], d);
  // 本次提交里追加有效审批 + 改判定器：审批不在基线，禁止放行（自批）。
  const cfgPath = path.join(d, "constraints.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.agentPathScope.trustRootApprovals = [
    {
      files: ["scripts/check-diff-scope.mjs"],
      approvedBy: "human",
      approvedAt: "2026-11-23",
      expiresAt: FUTURE_END,
    },
  ];
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  fs.appendFileSync(
    path.join(d, "scripts", "check-diff-scope.mjs"),
    "\n// self-approved change\n",
    "utf8"
  );
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "change"], d);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--base", base, "--json"],
    { cwd: d, encoding: "utf8", env: { ...process.env, DIFF_BASE_SHA: "" } }
  );
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hit =
    r.status === 1 && verdict?.violations?.some((v) => v.file === "scripts/check-diff-scope.mjs");
  console.log(`${hit ? "PASS" : "FAIL"} 自批（审批只在 HEAD）仍被抓 (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

// 基线里有有效审批时判定器改动放行（审批先于改动合并的正向路径）。
{
  total++;
  const d = scaffold(`case-${total}`, {
    approval: [
      {
        files: ["scripts/check-diff-scope.mjs", "scripts/check-diff-scope.negative.mjs"],
        approvedBy: "human",
        approvedAt: "2026-11-23",
        expiresAt: FUTURE_END,
      },
    ],
  });
  fs.writeFileSync(path.join(d, "README.md"), "base\n", "utf8");
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "base"], d);
  const base = sh(["rev-parse", "HEAD"], d);
  fs.appendFileSync(
    path.join(d, "scripts", "check-diff-scope.mjs"),
    "\n// pre-approved change\n",
    "utf8"
  );
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "change"], d);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--base", base, "--json"],
    { cwd: d, encoding: "utf8", env: { ...process.env, DIFF_BASE_SHA: "" } }
  );
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hit = r.status === 0 && verdict?.ok === true;
  console.log(`${hit ? "PASS" : "FAIL"} 基线有效审批覆盖时判定器改动放行 (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

total++;
{
  const d = scaffold(`case-${total}`);
  fs.writeFileSync(path.join(d, "README.md"), "only commit\n", "utf8");
  sh(["add", "."], d);
  sh(["commit", "-q", "-m", "initial"], d);
  const head = sh(["rev-parse", "HEAD"], d);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--base", head, "--json"],
    {
      cwd: d,
      encoding: "utf8",
      env: { ...process.env, DIFF_BASE_SHA: "" },
    }
  );
  const hit = r.status === 2;
  console.log(`${hit ? "PASS" : "FAIL"} base 等于 HEAD 时拒绝空 diff (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

// 2026-11-24（#34）：ci.yml 五个安全锚点整块逐字比对的成对负测。
// 篡改每个锚点都必须被抓；只改非锚点注释必须放行。
function mutateCi(d, from, to) {
  const p = path.join(d, ".github/workflows/ci.yml");
  const s = fs.readFileSync(p, "utf8");
  if (!s.includes(from)) throw new Error("锚点基线文本缺失：" + from);
  fs.writeFileSync(p, s.replace(from, to), "utf8");
}

runCase(
  "ci.yml 安全锚点 concurrency 篡改被抓",
  (d) => mutateCi(d, "cancel-in-progress: true", "cancel-in-progress: false"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 permissions 篡改被抓",
  (d) => mutateCi(d, "      contents: read", "      contents: write"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 checkout pin 篡改被抓",
  (d) =>
    mutateCi(d, "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "actions/checkout@v4"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 verify-full 篡改被抓（--full 改 --only）",
  (d) => mutateCi(d, "npm run verify -- --full", "npm run verify -- --only=typecheck"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 evidence-gate 篡改被抓（删 check-evidence）",
  (d) => mutateCi(d, "run: node scripts/check-evidence.mjs", "run: echo skipped"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 非锚点注释改动放行（不误伤正常维护）",
  (d) => mutateCi(d, "# 最小权限：验证作业只需要读代码", "# 最小权限：验证作业只需要读取仓库代码"),
  0
);

runCase(
  "ci.yml 门禁 step 注入 --base 被抓（安全模板仍生效）",
  (d) =>
    mutateCi(
      d,
      "DIFF_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before || '' }}",
      "DIFF_BASE_SHA: ${{ github.event.before }} --base HEAD"
    ),
  1,
  ".github/workflows/ci.yml"
);

// 2026-11-24（项2）：基线无门禁 step 时，首次引入必须过安全模板校验（禁止 --base、必须 DIFF_BASE_SHA）。
// 原「门禁 step 注入 --base」用例因基线已有 gate step，命中的是整块比对分支，覆盖不到 !gateBefore 模板分支。
function ciWithoutGate(d) {
  const p = path.join(d, ".github", "workflows", "ci.yml");
  const s = fs.readFileSync(p, "utf8");
  const start = s.indexOf("      - name: 改动路径白名单门禁");
  if (start < 0) throw new Error("基线门禁 step 未找到");
  const next = s.indexOf("\n      - name:", start + 1);
  if (next < 0) throw new Error("门禁 step 的下一个 step 未找到");
  // 保留前导注释，删掉整个门禁 step；next+1 保留下一个 step 的行首缩进。
  fs.writeFileSync(p, s.slice(0, start) + s.slice(next + 1), "utf8");
  return p;
}

function runGateIntroCase(label, gateText, wantViolation) {
  total++;
  const d = scaffold(`case-${total}`);
  const p = ciWithoutGate(d);
  fs.writeFileSync(path.join(d, "README.md"), "base\n", "utf8");
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "base"], d);
  const base = sh(["rev-parse", "HEAD"], d);
  // 当前提交：在门禁注释后插入 gate step（基线无 gate，故走 !gateBefore 模板分支）。
  const s = fs.readFileSync(p, "utf8");
  const anchor =
    "      # 基线取 push.before / PR base.sha；全 0 SHA 由脚本回退根提交（fail-closed）。\n";
  const at = s.indexOf(anchor);
  if (at < 0) throw new Error("插入锚点未找到");
  fs.writeFileSync(
    p,
    s.slice(0, at + anchor.length) + gateText + "\n" + s.slice(at + anchor.length),
    "utf8"
  );
  sh(["add", "-A"], d);
  sh(["commit", "-q", "-m", "change"], d);
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts", "check-diff-scope.mjs"), "--base", base, "--json"],
    { cwd: d, encoding: "utf8", env: { ...process.env, DIFF_BASE_SHA: "" } }
  );
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hit = wantViolation
    ? r.status === 1 && verdict?.violations?.some((v) => v.reason?.includes("首次引入的门禁接线"))
    : r.status === 0 && verdict?.ok === true;
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-400));
}

runGateIntroCase(
  "无 before：引入含 --base 且缺 DIFF_BASE_SHA 的门禁接线被抓（模板分支）",
  "      - name: 改动路径白名单门禁\n        run: node scripts/check-diff-scope.mjs --out artifacts/diff-scope.json --base HEAD\n        env:\n          DIFF_BASE_SHA: ${{ github.event.before }}",
  true
);

runGateIntroCase(
  "无 before：引入合规门禁接线放行（模板正向）",
  "      - name: 改动路径白名单门禁\n        run: node scripts/check-diff-scope.mjs --out artifacts/diff-scope.json\n        env:\n          DIFF_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before || '' }}",
  false
);

// 评审发现：上面「含 --base 且缺 DIFF_BASE_SHA」用例实际含 DIFF_BASE_SHA，只覆盖 --base 分支。
// 补一条真正缺 DIFF_BASE_SHA（且无 --base）的用例，覆盖模板的 !includes 分支。
runGateIntroCase(
  "无 before：缺 DIFF_BASE_SHA 的门禁接线被抓（模板另一半）",
  "      - name: 改动路径白名单门禁\n        run: node scripts/check-diff-scope.mjs --out artifacts/diff-scope.json",
  true
);
// #41 A1 信任根扩大：verify.mjs / check-evidence.mjs 纳入 trustFiles 后，
// 改动它们需人工审批，无审批必须被抓（用户 2026-11-28 批准 A1，审批先单独合并）。
runCase(
  "A1 正向：verify.mjs 未改动放行",
  (d) => {
    fs.mkdirSync(path.join(d, "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "src", "a.ts"), "export const a = 2;\n", "utf8");
  },
  0
);
runCase(
  "A1 负向：改 verify.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "verify.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/verify.mjs",
  { noApproval: true }
);
runCase(
  "A1 负向：改 check-evidence.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "check-evidence.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/check-evidence.mjs",
  { noApproval: true }
);
// #49/#50：CD 成功断言、负测与 cd.yml 接线纳入 trustFiles 后，改动必须有审批。
runCase(
  "CD 门禁正向：check-cd.mjs 未改动放行",
  (d) => {
    fs.mkdirSync(path.join(d, "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "src", "b.ts"), "export const b = 2;\n", "utf8");
  },
  0
);
runCase(
  "CD 门禁负向：改 check-cd.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "check-cd.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/check-cd.mjs",
  { noApproval: true }
);
runCase(
  "CD 门禁负向：改 check-cd.negative.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "check-cd.negative.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/check-cd.negative.mjs",
  { noApproval: true }
);
runCase(
  "CD 门禁负向：改 cd.yml 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, ".github", "workflows", "cd.yml"), "\n# injected\n", "utf8");
  },
  1,
  ".github/workflows/cd.yml",
  { noApproval: true }
);

// 2026-12-07 扫描治理项：新增 trustFiles 全部要有「无审批篡改被抓」负测。
for (const file of [
  "scripts/check-constraints.mjs",
  "scripts/check-constraints.negative.mjs",
  "scripts/check-guards.mjs",
  "scripts/check-guards.negative.mjs",
  "scripts/check-docs-structure.mjs",
  "scripts/check-docs-structure.negative.mjs",
  "scripts/check-evidence.negative.mjs",
]) {
  runCase(
    `信任根负向：改 ${file} 无审批被抓`,
    (d) => {
      fs.appendFileSync(path.join(d, file), "\n// injected\n", "utf8");
    },
    1,
    file,
    { noApproval: true }
  );
}
runCase(
  "信任根负向：改 docker.yml 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, ".github", "workflows", "docker.yml"), "\n# injected\n", "utf8");
  },
  1,
  ".github/workflows/docker.yml",
  { noApproval: true }
);

// 2026-12-10（#55 加固 PR-4）：deps 检测与两个 audit step 纳入 CI_ANCHORS 后，
// 对应的成对负测——篡改其中任何一个都必须被抓。
runCase(
  "ci.yml 安全锚点 deps-detect 篡改被抓（changed=true 反转为 false，破坏 fail-closed）",
  (d) => mutateCi(d, "          changed=true", "          changed=false"),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 audit-prod 篡改被抓（run 注入 echo tampered）",
  (d) =>
    mutateCi(
      d,
      "run: npm audit --omit=dev --audit-level=moderate",
      "run: npm audit --omit=dev --audit-level=moderate && echo tampered"
    ),
  1,
  ".github/workflows/ci.yml"
);

runCase(
  "ci.yml 安全锚点 audit-full 降级被抓（audit-level=moderate 改 low）",
  (d) => mutateCi(d, "run: npm audit --audit-level=moderate", "run: npm audit --audit-level=low"),
  1,
  ".github/workflows/ci.yml"
);

// #55 加固 PR-4：security-audit.yml 与 experience-index.mjs 进入 trustFiles，
// 无审批篡改必须被抓；框架支持 { approval } 注入基线审批，正向用例验证放行路径。
runCase(
  "信任根负向：改 security-audit.yml 无审批被抓",
  (d) => {
    fs.appendFileSync(
      path.join(d, ".github", "workflows", "security-audit.yml"),
      "\n# injected\n",
      "utf8"
    );
  },
  1,
  ".github/workflows/security-audit.yml",
  { noApproval: true }
);

runCase(
  "信任根负向：改 experience-index.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "experience-index.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/experience-index.mjs",
  { noApproval: true }
);

runCase(
  "信任根正向：security-audit.yml 与 experience-index.mjs 有基线审批时改动放行",
  (d) => {
    fs.appendFileSync(
      path.join(d, ".github", "workflows", "security-audit.yml"),
      "\n# pre-approved guard change\n",
      "utf8"
    );
    fs.appendFileSync(
      path.join(d, "scripts", "experience-index.mjs"),
      "\n// pre-approved change\n",
      "utf8"
    );
  },
  0,
  null,
  {
    approval: [
      {
        files: [".github/workflows/security-audit.yml", "scripts/experience-index.mjs"],
        approvedBy: "human",
        approvedAt: "2026-12-10",
        // 该夹具原为 2027-06-30（半年期短审批），保持中期到期语义不变。
        expiresAt: FUTURE_MID,
      },
    ],
  }
);

// #60（2026-12-30）：check-audit-drift 判定器与负测进入 trustFiles（ci.yml 锚点未改，
// 因 ci.yml 锚点按设计不走文件级审批豁免，PR 侧暂保持严格审计）。
runCase(
  "信任根负向：改 check-audit-drift.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "check-audit-drift.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/check-audit-drift.mjs",
  { noApproval: true }
);

runCase(
  "信任根正向：security-audit.yml 与 check-audit-drift.mjs 有基线审批时改动放行",
  (d) => {
    fs.appendFileSync(
      path.join(d, ".github", "workflows", "security-audit.yml"),
      "\n# pre-approved #60 wiring change\n",
      "utf8"
    );
    fs.appendFileSync(
      path.join(d, "scripts", "check-audit-drift.mjs"),
      "\n// pre-approved #60 classifier change\n",
      "utf8"
    );
  },
  0,
  null,
  {
    approval: [
      {
        files: [".github/workflows/security-audit.yml", "scripts/check-audit-drift.mjs"],
        approvedBy: "human",
        approvedAt: "2026-12-30",
        expiresAt: FUTURE_END,
      },
    ],
  }
);

// #67（2026-12-31）：经验文档 append-only 判定器进入 trustFiles，
// 无审批改动必须被抓；有未过期基线审批时放行（与 #60 用例同模式）。
runCase(
  "信任根负向：改 check-experience-append-only.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(
      path.join(d, "scripts", "check-experience-append-only.mjs"),
      "\n// injected\n",
      "utf8"
    );
  },
  1,
  "scripts/check-experience-append-only.mjs",
  { noApproval: true }
);

runCase(
  "信任根正向：check-experience-append-only.mjs 有基线审批时改动放行",
  (d) => {
    fs.appendFileSync(
      path.join(d, "scripts", "check-experience-append-only.mjs"),
      "\n// pre-approved #67 gate change\n",
      "utf8"
    );
  },
  0,
  null,
  {
    approval: [
      {
        files: ["scripts/check-experience-append-only.mjs"],
        approvedBy: "human",
        approvedAt: "2026-12-31",
        expiresAt: FUTURE_END,
      },
    ],
  }
);

// #65（A6，2027-01-01）：FTS 护栏判定器与负测进入 trustFiles，
// 无审批改动必须被抓；有未过期基线审批时放行（与 #60/#67 用例同模式）。
runCase(
  "信任根负向：改 check-scripts-fts.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(path.join(d, "scripts", "check-scripts-fts.mjs"), "\n// injected\n", "utf8");
  },
  1,
  "scripts/check-scripts-fts.mjs",
  { noApproval: true }
);

runCase(
  "信任根负向：改 check-scripts-fts.negative.mjs 无审批被抓",
  (d) => {
    fs.appendFileSync(
      path.join(d, "scripts", "check-scripts-fts.negative.mjs"),
      "\n// injected\n",
      "utf8"
    );
  },
  1,
  "scripts/check-scripts-fts.negative.mjs",
  { noApproval: true }
);

runCase(
  "信任根正向：check-scripts-fts 判定器与负测有基线审批时改动放行",
  (d) => {
    fs.appendFileSync(
      path.join(d, "scripts", "check-scripts-fts.mjs"),
      "\n// pre-approved #65 gate change\n",
      "utf8"
    );
    fs.appendFileSync(
      path.join(d, "scripts", "check-scripts-fts.negative.mjs"),
      "\n// pre-approved #65 negative change\n",
      "utf8"
    );
  },
  0,
  null,
  {
    approval: [
      {
        files: ["scripts/check-scripts-fts.mjs", "scripts/check-scripts-fts.negative.mjs"],
        approvedBy: "human",
        approvedAt: "2027-01-01",
        expiresAt: FUTURE_END,
      },
    ],
  }
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
