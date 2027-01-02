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

// 2027-01-02 回归：cron 容器内 node 目标 ↔ deploy/<目标> ↔ Dockerfile runner COPY
const writeCron = (d, name, content) => {
  fs.mkdirSync(path.join(d, "deploy"), { recursive: true });
  fs.writeFileSync(path.join(d, "deploy", name), content, "utf8");
};
const writeDeployScript = (d, rel) => {
  const p = path.join(d, "deploy", rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "// fake cron target\n", "utf8");
};
const FAKE_CRON =
  "#!/usr/bin/env bash\n" +
  "set -euo pipefail\n" +
  'CONTAINER="$(cut -d\u0027|\u0027 -f1 /var/lib/xianbaoju/bluegreen.active 2>/dev/null || true)"\n' +
  '[ -n "${CONTAINER:-}" ] || CONTAINER=ciying-web\n' +
  "docker exec -w /app \\\n" +
  '  "$CONTAINER" \\\n' +
  '  node --experimental-strip-types fake-digest/send-fake.mjs "$@" 2>&1\n';
const FAKE_COPY = "COPY --from=builder /app/deploy/fake-digest/ ./fake-digest/\n";

runCase(
  "cron 指向的容器内脚本 runner 未 COPY 被抓",
  (d) => {
    writeCron(d, "fake-digest-cron.sh", FAKE_CRON);
    writeDeployScript(d, "fake-digest/send-fake.mjs");
  },
  1,
  "Dockerfile runner 未 COPY deploy/fake-digest/ 到 ./fake-digest/"
);
runCase(
  "cron 容器内脚本补上 runner COPY 后全 PASS",
  (d) => {
    writeCron(d, "fake-digest-cron.sh", FAKE_CRON);
    writeDeployScript(d, "fake-digest/send-fake.mjs");
    rewrite(
      d,
      "Dockerfile",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n" + FAKE_COPY
    );
  },
  0,
  "[build-context] PASS"
);
runCase(
  "cron 引用的脚本在 deploy/ 下缺失被抓",
  (d) => {
    writeCron(d, "fake-digest-cron.sh", FAKE_CRON);
    rewrite(
      d,
      "Dockerfile",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n" + FAKE_COPY
    );
  },
  1,
  "cron 引用的脚本在 deploy/ 下不存在：fake-digest/send-fake.mjs"
);
runCase(
  "容器内 node 目标解析为空时 fail-closed",
  (d) => {
    writeCron(
      d,
      "fake-digest-cron.sh",
      "#!/usr/bin/env bash\n" +
        "CONTAINER=ciying-web\n" +
        'docker exec -w /app "$CONTAINER" node --experimental-strip-types "${SCRIPT:-}" 2>&1\n'
    );
    writeDeployScript(d, "fake-digest/send-fake.mjs");
    rewrite(
      d,
      "Dockerfile",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n" + FAKE_COPY
    );
  },
  1,
  "中的容器内 node 目标解析失败（解析规则被改坏？"
);
runCase(
  "docker cp 进容器的根目录脚本不要求镜像 COPY",
  (d) => {
    writeCron(
      d,
      "fake-root-cron.sh",
      "#!/usr/bin/env bash\n" +
        "CONTAINER=ciying-web\n" +
        'sudo docker cp /srv/xianbaoju/deploy/fake-root.mjs "$CONTAINER:/app/fake-root.mjs"\n' +
        'sudo docker exec -w /app "$CONTAINER" node fake-root.mjs --apply 2>&1\n'
    );
  },
  0,
  "[build-context] PASS"
);
runCase(
  "docker cp 进容器的子目录脚本不要求镜像 COPY",
  (d) => {
    writeCron(
      d,
      "fake-cp-cron.sh",
      "#!/usr/bin/env bash\n" +
        "CONTAINER=ciying-web\n" +
        'sudo docker cp /srv/xianbaoju/scripts/send-cp.mjs "$CONTAINER:/app/fake-cp/send-cp.mjs"\n' +
        'sudo docker exec -w /app "$CONTAINER" node --experimental-strip-types fake-cp/send-cp.mjs 2>&1\n'
    );
  },
  0,
  "[build-context] PASS"
);

// 2027-01-02 归一：`node ./fake-digest/send-fake.mjs` 应剥掉开头 `./` 后再与 deploy/ 和 runner COPY 对齐
// （不归一会被误判成 `dir=.`，既有缺 COPY 的 FAIL 提示也会变成 deploy/./ 而非 deploy/fake-digest/）。
const FAKE_CRON_DOT = FAKE_CRON.replace(
  "node --experimental-strip-types fake-digest/send-fake.mjs",
  "node --experimental-strip-types ./fake-digest/send-fake.mjs"
);
runCase(
  "./ 前缀 cron 目标缺 runner COPY 仍被抓（剥 ./ 归一）",
  (d) => {
    if (FAKE_CRON_DOT === FAKE_CRON) throw new Error("变异未生效：./ 前缀未注入");
    writeCron(d, "fake-digest-cron.sh", FAKE_CRON_DOT);
    writeDeployScript(d, "fake-digest/send-fake.mjs");
  },
  1,
  "Dockerfile runner 未 COPY deploy/fake-digest/ 到 ./fake-digest/"
);
runCase(
  "./ 前缀 cron 目标补上 runner COPY 后全 PASS（剥 ./ 归一）",
  (d) => {
    if (FAKE_CRON_DOT === FAKE_CRON) throw new Error("变异未生效：./ 前缀未注入");
    writeCron(d, "fake-digest-cron.sh", FAKE_CRON_DOT);
    writeDeployScript(d, "fake-digest/send-fake.mjs");
    rewrite(
      d,
      "Dockerfile",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n",
      "COPY --from=builder /app/node_modules/nodemailer ./node_modules/nodemailer\n" + FAKE_COPY
    );
  },
  0,
  "[build-context] PASS"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
