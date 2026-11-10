#!/usr/bin/env node
/**
 * Docker 配置静态一致性检查 —— 本机没有 docker 时也能跑。
 *
 * 抓的是编译/类型检查抓不到的漂移：
 * - Dockerfile 的 ARG NEXT_PUBLIC_* / compose 的 build.args / CI 的 env 是三处清单，
 *   任一处漏掉就是「build 绿但页面里恒为 undefined」；
 * - compose 的 args 值若写死常量而非 ${同名变量}，改配置也不会生效；
 * - web/backup 共用同一 image 名，args 不一致会互相覆盖；删掉整块 args 则是更隐蔽的不一致；
 * - DB_PATH 与 volumes 挂载前缀不一致会「挂了 data 却读到空库」；
 * - .dockerignore 的否定规则可能把密钥文件放回构建上下文。
 *
 * 用法：node scripts/check-docker.mjs [--out artifacts/docker-check.json]
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const PUBLIC_PREFIX = "NEXT_PUBLIC_";
const EXPECTED_DB = "/app/data/zhxb.db";
const SENTINEL_CHECK = "ci-sentinel-site";

const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(ROOT, argv[outIdx + 1]) : null;

const problems = [];
const checks = {};
const dockerfile = read("Dockerfile");
const compose = read("docker-compose.yml");
const ignore = read(".dockerignore");
const workflow = read(".github/workflows/docker.yml");

const lines = dockerfile.split(/\r?\n/);
const buildLine = lines.findIndex((l) => /^RUN\s+npm run build/.test(l));
if (buildLine < 0) {
  problems.push("Dockerfile 里找不到 RUN npm run build，无法确定 ARG 的生效阶段");
}

const publicArgs = [];
for (let i = 0; i < lines.length; i += 1) {
  const m = /^ARG\s+(NEXT_PUBLIC_[A-Z0-9_]+)\s*=/.exec(lines[i]);
  if (!m) continue;
  const name = m[1];
  publicArgs.push(name);
  if (buildLine >= 0 && i > buildLine) {
    problems.push(`${name} 声明在 RUN npm run build 之后，构建期不会生效`);
  }
  if (!lines.some((l) => new RegExp(`^ENV\\s+${name}=\\$${name}\\s*$`).test(l))) {
    problems.push(`Dockerfile 缺少 ${name} 的 ENV ${name}=$${name} 注入`);
  }
}
if (publicArgs.length === 0) problems.push("Dockerfile 里找不到任何 NEXT_PUBLIC_* ARG");
checks.dockerfilePublicArgs = publicArgs.length;

function parseArgBlocks(text) {
  const blocks = [];
  let entries = null;
  let argsIndent = -1;
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*args:[ \t]*(?:#.*)?$/.test(line)) {
      if (entries) blocks.push(entries);
      entries = [];
      argsIndent = line.length - line.trimStart().length;
      continue;
    }
    if (!entries) continue;
    const m = /^([ \t]+)([A-Z0-9_]+):[ \t]*(.*)$/.exec(line);
    if (m && m[1].length > argsIndent) {
      entries.push({ key: m[2], value: m[3].trim() });
      continue;
    }
    if (line.trim() !== "" && line.length - line.trimStart().length <= argsIndent) {
      blocks.push(entries);
      entries = null;
    }
  }
  if (entries) blocks.push(entries);
  return blocks;
}

const buildBlocks = [...compose.matchAll(/^[ \t]+build:[ \t]*$/gm)].length;
const argBlocks = parseArgBlocks(compose);
checks.composeBuildBlocks = buildBlocks;
checks.composeArgBlocks = argBlocks.length;
if (buildBlocks < 2) {
  problems.push(
    `compose 的 build 块少于 2（实际 ${buildBlocks}），web/backup 应共用同一镜像构建配置`
  );
}
if (argBlocks.length !== buildBlocks) {
  problems.push(
    `compose 的 args 块数(${argBlocks.length}) 与 build 块数(${buildBlocks}) 不一致：整块删除会绕过一致性检查`
  );
}
const baseKeys = (argBlocks[0] ?? [])
  .map((e) => e.key)
  .sort()
  .join(",");
for (let i = 0; i < argBlocks.length; i += 1) {
  const entries = argBlocks[i];
  const keys = entries.map((e) => e.key);
  const missing = publicArgs.filter((a) => !keys.includes(a));
  const extra = keys.filter((a) => a.startsWith(PUBLIC_PREFIX) && !publicArgs.includes(a));
  if (missing.length) problems.push(`compose 第 ${i + 1} 个 args 缺少：${missing.join(", ")}`);
  if (extra.length)
    problems.push(`compose 第 ${i + 1} 个 args 多出（Dockerfile 无此 ARG）：${extra.join(", ")}`);
  for (const e of entries) {
    if (!e.key.startsWith(PUBLIC_PREFIX)) continue;
    if (!e.value.startsWith(`\${${e.key}`)) {
      problems.push(`compose 的 ${e.key} 值未引用同名变量（实际 "${e.value}"），配置不会传入构建`);
    }
  }
  if (keys.slice().sort().join(",") !== baseKeys) {
    problems.push("compose 各服务的 build.args 键集合不一致：同名 image 会互相覆盖");
  }
}

const imageNames = [...compose.matchAll(/^[ \t]+image:[ \t]*(\S+)/gm)].map((m) => m[1]);
checks.composeImages = [...new Set(imageNames)];
if (imageNames.length < 2) {
  problems.push(
    `compose 的 image 少于 2 处（实际 ${imageNames.length}），删掉一个服务即可绕过同名校验`
  );
} else if (new Set(imageNames).size !== 1) {
  problems.push(`compose 各服务 image 名不一致：${imageNames.join(", ")}`);
}

const ciKeys = [...workflow.matchAll(/^[ \t]+(NEXT_PUBLIC_[A-Z0-9_]+):/gm)].map((m) => m[1]);
checks.ciEnvKeys = ciKeys.length;
for (const a of publicArgs) {
  if (!ciKeys.includes(a)) problems.push(`docker.yml 的构建 env 缺少 ${a}，CI 构建会让该值恒空`);
}
if (!new RegExp(`grep[^\\n]*${SENTINEL_CHECK}`).test(workflow)) {
  problems.push(`docker.yml 缺少对哨兵值 ${SENTINEL_CHECK} 的镜像内联验证命令（grep）`);
}

const dbPaths = [...compose.matchAll(/^[ \t]*DB_PATH[ \t]*:[ \t]*(\S+)/gm)].map((m) =>
  m[1].replace(/^["']|["']$/g, "")
);
checks.dbPaths = dbPaths;
if (dbPaths.length < 2) {
  problems.push(
    `compose 的 DB_PATH 少于 2 处（实际 ${dbPaths.length}），web/backup 必须指向同一库`
  );
}
if (new Set(dbPaths).size !== 1 || dbPaths[0] !== EXPECTED_DB) {
  problems.push(`DB_PATH 应统一为 ${EXPECTED_DB}，实际 ${dbPaths.join(", ")}`);
}
if (!/^[ \t]*-[ \t]*\.\/data:\/app\/data(?::ro)?[ \t]*$/m.test(compose)) {
  problems.push("compose 缺少 ./data:/app/data 挂载，DB_PATH 会指向空库");
}

const critical = [".env", "data", "node_modules", ".next", ".git"];
for (const must of critical) {
  const escaped = must.replace(/\./g, "\\.");
  if (!new RegExp(`^\\*{0,2}/?${escaped}(/|$)`, "m").test(ignore)) {
    problems.push(`.dockerignore 未排除 ${must}`);
  }
  if (new RegExp(`^!\\*{0,2}/?${escaped}(/|$)`, "m").test(ignore)) {
    problems.push(`.dockerignore 的否定规则把 ${must} 放回了构建上下文`);
  }
}
for (const pattern of ["**/.env", "**/.env.*", "deploy/tunnel-url.txt"]) {
  if (!ignore.includes(pattern)) problems.push(`.dockerignore 缺少 ${pattern} 排除规则`);
}

const result = {
  generatedAt: new Date().toISOString(),
  checker: "scripts/check-docker.mjs",
  ok: problems.length === 0,
  checks,
  problems,
};
console.log(`Dockerfile NEXT_PUBLIC_* ARG：${publicArgs.length} 个`);
console.log(`compose build/args 块：${buildBlocks}/${argBlocks.length} 个`);
console.log(`docker.yml 构建 env 键：${ciKeys.length} 个`);
console.log(`DB_PATH：${[...new Set(dbPaths)].join(", ") || "缺失"}`);
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.log(`证据已写入：${outPath}`);
}
if (problems.length > 0) {
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.error(`结果：FAIL（${problems.length} 项）`);
  process.exit(1);
}
console.log("结果：PASS");
