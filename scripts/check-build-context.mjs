#!/usr/bin/env node
/**
 * 构建上下文密钥门禁（CI 与 verify 共用，静态检查，不需要 Docker daemon）。
 *
 * 只检查规则是否存在与被 git 跟踪的文件清单，绝不读取或打印任何密钥值：
 * 1. .dockerignore 必须排除所有 .env* 与隧道地址；
 * 2. runner 段只允许 COPY scripts/backup.mjs，不得整体复制 scripts/；
 * 3. runner 段必须显式带上 cron 发信所需的 nodemailer（standalone 不会打包它）；
 * 4. 仓库里不得有被跟踪的非样例 .env* 文件；
 * 5. deploy/*-cron.sh 里「在容器内用 node 执行」的子目录 .mjs 目标必须真实存在于 deploy/<目标>，
 *    且 Dockerfile runner 有对应的 `COPY --from=builder /app/deploy/<dir>/ ./<dir>/`
 *    （2027-01-02 事故：trusted Dockerfile 缺 official-top-digest 的 COPY，cron 才 MODULE_NOT_FOUND）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const failures = [];
const read = (relative) => {
  const file = join(root, relative);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

const ignoreLines = read(".dockerignore")
  .split("\n")
  .map((line) => line.trim());
for (const rule of ["**/.env.*", "**/.env", ".env", "deploy/tunnel-url.txt"]) {
  // 按行精确匹配，避免注释里的同名文字造成假通过
  if (!ignoreLines.includes(rule)) failures.push(`.dockerignore 缺少排除规则 ${rule}`);
}

const dockerfile = read("Dockerfile");
const runnerStart = dockerfile.indexOf("AS runner");
const runner = runnerStart >= 0 ? dockerfile.slice(runnerStart) : dockerfile;
const scriptCopies = runner
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => /^COPY\b/i.test(line) && line.includes("scripts"));
if (scriptCopies.some((line) => !line.includes("backup.mjs"))) {
  failures.push("runner 仍在 COPY scripts/ 目录中的其它文件（含固定测试凭据/运维脚本）");
}
if (!scriptCopies.some((line) => line.includes("backup.mjs"))) {
  failures.push("runner 未带上运行期必需的 backup.mjs");
}
// digest cron 用 require("nodemailer")，该包不进 Next standalone bundle；
// 漏 COPY 时构建/启动都绿，只有真发信才报 MODULE_NOT_FOUND（2026-12-04 实测）。
if (
  !runner.match(
    /^COPY\s+--from=builder\s+\/app\/node_modules\/nodemailer\s+\.\/node_modules\/nodemailer\s*$/im
  )
) {
  failures.push("runner 未显式 COPY node_modules/nodemailer，cron 发信会 MODULE_NOT_FOUND");
}

// 2027-01-02 线上故障回归（07:00 QQ 日报连续两天 MODULE_NOT_FOUND）：
// deploy/*-cron.sh 用 `docker exec ... node [--flags] <dir>/<file>.mjs` 在容器内跑日报，
// 镜像由 Dockerfile runner 的 `COPY --from=builder /app/deploy/<dir>/ ./<dir>/` 提供脚本。
// 漏 COPY 时构建/启动都绿，只有 cron 真跑才报错 → 这里把「cron 目标 ↔ deploy/ 文件 ↔ runner COPY」静态对齐。
// 例外：同一脚本内已被 `docker cp ...:/app/<target>` 拷进容器的目标（prune-noimage-posts.mjs /
// score-post-validity.mjs）不依赖镜像 COPY，排除；无目录段的目标（直接放 /app 根）同样只可能靠 docker cp。
const CRON_NODE_TARGET = /\bnode\s+(?:--[A-Za-z0-9-]+(?:=\S+)?\s+)*([A-Za-z0-9._/-]+\.mjs)\b/g;
const CRON_CP_TARGET = /:\/app\/([A-Za-z0-9._/-]+\.mjs)\b/g;
const CRON_NODE_WORD = /\bnode\b/;
const CRON_DOCKER_EXEC = /\bdocker\s+exec\b/;
const deployRoot = join(root, "deploy");
const cronFiles =
  existsSync(deployRoot) && statSync(deployRoot).isDirectory()
    ? readdirSync(deployRoot)
        .filter((name) => /-cron\.sh$/.test(name))
        .sort()
    : [];
// runner 段 COPY 指令（按空白切 token）：COPY --from=builder /app/deploy/<dir>/ ./<dir>/
const runnerCopyTokens = runner
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => /^COPY\b/i.test(line))
  .map((line) => line.split(/\s+/));
const runnerCopiesDeployDir = (dir) =>
  runnerCopyTokens.some(
    (tokens) =>
      tokens.length === 4 &&
      tokens[0].toLowerCase() === "copy" &&
      tokens[1] === "--from=builder" &&
      tokens[2] === `/app/deploy/${dir}/` &&
      tokens[3] === `./${dir}/`
  );

const cronTargets = new Set();
let containerNodeCronFiles = 0;
let rawTargetCount = 0;
for (const file of cronFiles) {
  // 整行注释不算：注释里提到 node / docker exec 不应触发门禁
  const body = read(`deploy/${file}`)
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  if (!CRON_DOCKER_EXEC.test(body) || !CRON_NODE_WORD.test(body)) continue;
  containerNodeCronFiles++;
  // `node ./dir/x.mjs` 与 `node dir/x.mjs` 指同一容器内路径，统一剥掉开头的 `./`
  const normalize = (target) => target.replace(/^(\.\/)+/, "");
  const rawTargets = [...body.matchAll(CRON_NODE_TARGET)].map((m) => normalize(m[1]));
  rawTargetCount += rawTargets.length;
  // fail-closed：脚本确实是容器内 node cron，却一个目标都解析不出 → 解析规则被改坏，必须红
  if (!rawTargets.length) {
    failures.push(`cron 脚本 deploy/${file} 中的容器内 node 目标解析失败（解析规则被改坏？）`);
    continue;
  }
  const cpTargets = new Set([...body.matchAll(CRON_CP_TARGET)].map((m) => normalize(m[1])));
  for (const target of rawTargets) {
    if (cpTargets.has(target)) continue; // docker cp 进容器，不要求镜像自带
    if (!target.includes("/")) continue; // /app 根目录脚本只可能靠 docker cp
    cronTargets.add(target);
  }
}
if (containerNodeCronFiles > 0 && rawTargetCount === 0) {
  // 兜底：存在容器内 node cron 但整体一个目标都没解析出来（逐个文件的报错上面已给，
  // 这里防止以后有人改坏匹配逻辑让逐文件分支也失效而静默全绿）。
  if (!failures.some((item) => item.includes("解析失败"))) {
    failures.push(
      "cron 脚本中的容器内 node 目标解析失败（解析规则被改坏？deploy/*-cron.sh 存在容器内 node 调用但未提取到目标）"
    );
  }
}
for (const target of [...cronTargets].sort()) {
  if (!existsSync(join(root, "deploy", target))) {
    failures.push(`cron 引用的脚本在 deploy/ 下不存在：${target}`);
    continue;
  }
  const dir = target.split("/")[0];
  if (!runnerCopiesDeployDir(dir)) {
    failures.push(
      `Dockerfile runner 未 COPY deploy/${dir}/ 到 ./${dir}/（cron 目标 ${target} 在容器内会 MODULE_NOT_FOUND）`
    );
  }
}

try {
  const trackedEnvFiles = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(^|\/)\.env[^/]*$/.test(line) && !/\.(example|sample|template)$/.test(line));
  if (trackedEnvFiles.length) {
    failures.push(`被 git 跟踪的非样例 .env* 文件：${trackedEnvFiles.join(", ")}`);
  }
} catch {
  // 干净 runner 一定带 .git；读不到就明确失败，不静默跳过门禁
  failures.push("无法执行 git ls-files，构建上下文清单未核验");
}

if (failures.length) {
  console.error(`[build-context] FAIL\n${failures.map((item) => ` - ${item}`).join("\n")}`);
  process.exit(1);
}
const sortedCronTargets = [...cronTargets].sort();
console.log(
  "[build-context] PASS：密钥排除规则 / runner scripts 白名单 / 跟踪的 .env* 清单" +
    ` / cron 容器内 node 目标 ${sortedCronTargets.length} 个已由 runner COPY 覆盖` +
    `（${sortedCronTargets.join(", ") || "无"}）`
);
