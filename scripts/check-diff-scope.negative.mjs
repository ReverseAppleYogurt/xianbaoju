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
let pass = 0;
let total = 0;

function sh(args, cwd) {
  const r = spawnSync(gitExe, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function scaffold(name) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, ".github", "workflows"), { recursive: true });
  fs.copyFileSync(CHECKER, path.join(d, "scripts", "check-diff-scope.mjs"));
  fs.copyFileSync(CONFIG, path.join(d, "constraints.json"));
  fs.copyFileSync(
    path.join(here, "..", ".github", "workflows", "ci.yml"),
    path.join(d, ".github", "workflows", "ci.yml")
  );
  sh(["init", "-q"], d);
  sh(["config", "user.email", "test@example.invalid"], d);
  sh(["config", "user.name", "test"], d);
  return d;
}

function runCase(label, mutate, wantExit, wantFile) {
  total++;
  const d = scaffold(`case-${total}`);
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
  "判定器本体被改被抓",
  (d) => {
    const p = path.join(d, "scripts", "check-diff-scope.mjs");
    fs.appendFileSync(p, "\n// injected change\n", "utf8");
  },
  1,
  "scripts/check-diff-scope.mjs"
);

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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
