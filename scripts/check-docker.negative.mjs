import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 由工作区 docker-negative-test.mjs 迁入主项目，使 check-guards 能自动执行。
const here = path.dirname(fileURLToPath(import.meta.url));
const PROJ = path.resolve(here, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dockerneg-"));
const FILES = [
  "Dockerfile",
  "docker-compose.yml",
  ".dockerignore",
  ".github/workflows/docker.yml",
  "scripts/check-docker.mjs",
];
let pass = 0;
let total = 0;

function load() {
  const c = {};
  for (const f of FILES) c[f] = fs.readFileSync(path.join(PROJ, f), "utf8");
  return c;
}

// B2（独立评审）：不能只靠 exit 猜。每个变异必须命中 check-docker.mjs 的目标判据文案。
const HINTS = {
  "remove backup build.args block": "args 块数",
  "hardcode compose NEXT_PUBLIC_SITE_NAME value": "未引用同名变量",
  "drop NEXT_PUBLIC_SITE_NAME from docker.yml build env": "构建 env 缺少",
  "point DB_PATH at another database": "DB_PATH 应统一",
  "remove the grep inline-verification command but keep the sentinel env value": "缺少对哨兵值",
  "delete one compose image line": "compose 的 image 少于",
};

function runCase(name, mutate, expectedExit) {
  total++;
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, ".github/workflows"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "scripts"), { recursive: true });
  const c = load();
  const before = JSON.stringify(c);
  try {
    mutate(c);
  } catch (err) {
    console.log(`FAIL | ${name} | 变异异常 ${err.message}`);
    return;
  }
  if (expectedExit !== 0 && JSON.stringify(c) === before) {
    console.log(`FAIL | ${name} | 变异未生效`);
    return;
  }
  for (const [f, text] of Object.entries(c)) fs.writeFileSync(path.join(TMP, f), text, "utf8");
  let exit = 0;
  let out = "";
  try {
    out = execFileSync(process.execPath, [path.join(TMP, "scripts/check-docker.mjs")], {
      encoding: "utf8",
      stdio: "pipe",
      cwd: TMP,
    });
  } catch (e) {
    exit = e.status ?? -1;
    out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
  const firstProblem = (out.match(/[✗] (.+)/) ?? [])[1] ?? "(no problem line)";
  const hint = HINTS[name];
  const ok = exit === expectedExit && (!hint || firstProblem.includes(hint));
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name} | exit=${exit} expect=${expectedExit} | hint=${hint ?? "-"} | ${firstProblem.trim()}`
  );
  if (ok) pass++;
}

runCase("baseline unchanged", () => {}, 0);

runCase(
  "remove backup build.args block",
  (c) => {
    const marker = "      args:\n";
    const first = c["docker-compose.yml"].indexOf(marker);
    const second = c["docker-compose.yml"].indexOf(marker, first + marker.length);
    const after = c["docker-compose.yml"].slice(second);
    const next = after.indexOf("\n    image:");
    c["docker-compose.yml"] = c["docker-compose.yml"].slice(0, second) + after.slice(next + 1);
  },
  1
);

runCase(
  "hardcode compose NEXT_PUBLIC_SITE_NAME value",
  (c) => {
    c["docker-compose.yml"] = c["docker-compose.yml"].replace(
      "NEXT_PUBLIC_SITE_NAME: ${NEXT_PUBLIC_SITE_NAME:-}",
      "NEXT_PUBLIC_SITE_NAME: hardcoded"
    );
  },
  1
);

runCase(
  "drop NEXT_PUBLIC_SITE_NAME from docker.yml build env",
  (c) => {
    c[".github/workflows/docker.yml"] = c[".github/workflows/docker.yml"].replace(
      /^ {10}NEXT_PUBLIC_SITE_NAME:.*\n/m,
      ""
    );
  },
  1
);

runCase(
  "point DB_PATH at another database",
  (c) => {
    c["docker-compose.yml"] = c["docker-compose.yml"].replaceAll(
      "/app/data/zhxb.db",
      "/app/data/other.db"
    );
  },
  1
);

runCase(
  "remove the grep inline-verification command but keep the sentinel env value",
  (c) => {
    c[".github/workflows/docker.yml"] = c[".github/workflows/docker.yml"].replace(
      "grep -rq ci-sentinel /app/.next && ",
      ""
    );
  },
  1
);

runCase(
  "delete one compose image line",
  (c) => {
    c["docker-compose.yml"] = c["docker-compose.yml"].replace(
      /^ {4}image: ciying-xianbao:latest\n/m,
      ""
    );
  },
  1
);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
