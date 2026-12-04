import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-build-context.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "buildctxneg-"));
let pass = 0;
let total = 0;

// 被检脚本用 execFileSync("git", ...)：Windows 上需把 PortableGit 放进 PATH；
// CI（Linux）自带 git，直接用系统 PATH。
const portableGitCmd =
  process.platform === "win32"
    ? "C:\\Users\\Administrator\\.workbuddy\\binaries\\PortableGit\\versions\\1.3.0\\cmd"
    : null;
const gitExe = portableGitCmd ? path.join(portableGitCmd, "git.exe") : "git";
const env = portableGitCmd
  ? { ...process.env, PATH: `${portableGitCmd};${process.env.PATH}` }
  : process.env;

const RULES = ["**/.env.*", "**/.env", ".env", "deploy/tunnel-url.txt"];
const DOCKERFILE =
  "FROM node:22 AS runner\n" +
  "COPY scripts/backup.mjs /app/scripts/backup.mjs\n" +
  "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n";

function runCase(label, mutate, wantExit, hint) {
  total++;
  const d = path.join(tmp, `case-${total}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, ".dockerignore"), `${RULES.join("\n")}\n`, "utf8");
  fs.writeFileSync(path.join(d, "Dockerfile"), DOCKERFILE, "utf8");
  execFileSync(gitExe, ["init", "-q"], { cwd: d, env });
  try {
    mutate(d);
  } catch (err) {
    console.log(`FAIL ${label} (${err.message})`);
    return;
  }
  const r = spawnSync(process.execPath, [script], { cwd: d, encoding: "utf8", env });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const hit = r.status === wantExit && (!hint || out.includes(hint));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, hint=${hint ?? "-"})`);
  if (hit) pass++;
  else if (!hint || !out.includes(hint)) console.log(out.slice(-300));
}

const rewrite = (d, file, from, to) => {
  const p = path.join(d, file);
  const text = fs.readFileSync(p, "utf8");
  const next = text.replace(from, to);
  if (next === text) throw new Error(`变异未生效：${file}`);
  fs.writeFileSync(p, next, "utf8");
};

runCase("基线空仓库全 PASS", () => {}, 0, "[build-context] PASS");
runCase(
  ".dockerignore 缺规则被抓",
  (d) => rewrite(d, ".dockerignore", "**/.env\n", ""),
  1,
  "缺少排除规则"
);
runCase(
  "runner 整体 COPY scripts/ 被抓",
  (d) =>
    rewrite(
      d,
      "Dockerfile",
      "COPY scripts/backup.mjs /app/scripts/backup.mjs",
      "COPY scripts/ /app/scripts/"
    ),
  1,
  "仍在 COPY scripts/ 目录"
);
runCase(
  "runner 丢 backup.mjs 被抓",
  (d) => rewrite(d, "Dockerfile", "COPY scripts/backup.mjs /app/scripts/backup.mjs\n", ""),
  1,
  "未带上运行期必需的 backup.mjs"
);
runCase(
  "runner 丢 nodemailer 被抓",
  (d) =>
    rewrite(
      d,
      "Dockerfile",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n",
      ""
    ),
  1,
  "未显式 COPY node_modules/nodemailer"
);
runCase(
  "被 git 跟踪的 .env.local 被抓",
  (d) => {
    fs.writeFileSync(path.join(d, ".env.local"), "WORKER_TOKEN=x\n", "utf8");
    execFileSync(gitExe, ["add", ".env.local"], { cwd: d, env });
  },
  1,
  "被 git 跟踪的非样例 .env*"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
