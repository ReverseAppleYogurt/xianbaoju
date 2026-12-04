#!/usr/bin/env node
/**
 * 构建上下文密钥门禁（CI 与 verify 共用，静态检查，不需要 Docker daemon）。
 *
 * 只检查规则是否存在与被 git 跟踪的文件清单，绝不读取或打印任何密钥值：
 * 1. .dockerignore 必须排除所有 .env* 与隧道地址；
 * 2. runner 段只允许 COPY scripts/backup.mjs，不得整体复制 scripts/；
 * 3. runner 段必须显式带上 cron 发信所需的 nodemailer（standalone 不会打包它）；
 * 4. 仓库里不得有被跟踪的非样例 .env* 文件。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
console.log("[build-context] PASS：密钥排除规则 / runner scripts 白名单 / 跟踪的 .env* 清单");
