#!/usr/bin/env node
/**
 * 接手现场快照（docs/HANDOFF.md 的唯一数据源）。
 *
 * 只做三件事：
 * 1) 采集 git 现场：HEAD / 分支 / 上游 ahead-behind / 工作树改动 / 最近 5 次提交；
 * 2) 采集本地证据：artifacts/ 下最新 verify-*.json 的 mode/ok/失败步骤、最近部署证据文件名；
 * 3) 把结果写回 docs/HANDOFF.md 的 HANDOFF:STATE 区块（--write），或校验该区块是否过期（--check）。
 *
 * 设计约束：
 * - 默认只读，不联网；线上锚点需 SSH，命令写在 docs/HANDOFF.md §0。
 * - 不解析、不改写 HANDOFF 的其它段落，只替换 `<!-- HANDOFF:STATE:BEGIN -->` 到 END 之间。
 * - --check 允许「记录 HEAD 是现场 HEAD 的祖先」（提交文档本身会让 HEAD 前进），
 *   但分支不一致、HEAD 被重写或落后超过 20 个提交时非 0 退出，把「文档腐坏」变成可执行检查。
 *
 * 用法：
 *   node scripts/handoff-status.mjs            # 打印 markdown 快照
 *   node scripts/handoff-status.mjs --json     # 打印机器可读 JSON
 *   node scripts/handoff-status.mjs --write    # 刷新 docs/HANDOFF.md 的状态区块
 *   node scripts/handoff-status.mjs --check    # 校验状态区块是否仍与现场一致
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = path.join(ROOT, "artifacts");
const HANDOFF = path.join(ROOT, "docs", "HANDOFF.md");
const BEGIN = "<!-- HANDOFF:STATE:BEGIN -->";
const END = "<!-- HANDOFF:STATE:END -->";
const MAX_STALE_COMMITS = 20;

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const doWrite = argv.includes("--write");
const doCheck = argv.includes("--check");

const GIT_CANDIDATES = [
  process.env.GIT_BIN,
  "git",
  "C:\\Users\\Administrator\\.workbuddy\\binaries\\PortableGit\\versions\\1.3.0\\cmd\\git.exe",
];

let gitBin = null;
for (const candidate of GIT_CANDIDATES) {
  if (!candidate) continue;
  const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
  if (probe.status === 0) {
    gitBin = candidate;
    break;
  }
}

const git = (args) => {
  if (!gitBin) return { ok: false, out: "" };
  // core.quotepath=false：否则中文路径被输出成带引号的八进制串，HANDOFF 里不可读
  const result = spawnSync(gitBin, ["-c", "core.quotepath=false", "-C", ROOT, ...args], {
    encoding: "utf8",
  });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
};

const latestVerify = () => {
  if (!fs.existsSync(ARTIFACTS)) return null;
  const names = fs
    .readdirSync(ARTIFACTS)
    .filter((name) => /^verify-\d{8}-\d{6}\.json$/.test(name))
    .sort();
  if (names.length === 0) return null;
  const name = names[names.length - 1];
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, name), "utf8"));
    const steps = Array.isArray(data.steps) ? data.steps : [];
    // verify.mjs 把锚点写在 environment 下；兼容历史版本写在顶层的情况
    const env = data.environment && typeof data.environment === "object" ? data.environment : {};
    const failed = steps
      .filter((step) => typeof step.exitCode === "number" && step.exitCode !== 0)
      .map((step) => `${step.id}(${step.exitCode})`);
    return {
      name,
      mode: data.mode ?? null,
      ok: data.ok === true,
      gitCommit: env.gitCommit ?? data.gitCommit ?? null,
      startedHead: env.startedHead ?? data.startedHead ?? null,
      endedHead: env.endedHead ?? data.endedHead ?? null,
      failed,
    };
  } catch {
    return { name, error: "unparsable" };
  }
};

const latestDeploy = () => {
  if (!fs.existsSync(ARTIFACTS)) return [];
  return fs
    .readdirSync(ARTIFACTS)
    .filter((name) => /^deploy-.*\.txt$/.test(name) || /^cd-deploy-console.*\.log$/.test(name))
    .map((name) => ({ name, mtime: fs.statSync(path.join(ARTIFACTS, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 3);
};

const trustStage = () => {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(ROOT, "constraints.json"), "utf8"));
    return {
      stage: json.trustLadder?.stage ?? null,
      stageName: json.trustLadder?.stageName ?? null,
    };
  } catch {
    return { stage: null, stageName: null };
  }
};

const snapshot = () => {
  const head = git(["rev-parse", "HEAD"]).out;
  const short = head ? head.slice(0, 7) : "unknown";
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).out || "unknown";
  const upstream = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).out;

  let ahead = null;
  let behind = null;
  if (upstream) {
    const counts = git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`]).out.split(
      /\s+/
    );
    if (counts.length === 2) {
      behind = Number(counts[0]);
      ahead = Number(counts[1]);
    }
  }

  // 快照载体自身不计入「待接手改动」，否则每次刷新都会把自己算进去，读者无法判断真实待办
  const dirty = git(["status", "--porcelain=v1"])
    .out.split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => !line.includes("docs/HANDOFF.md"));
  const commits = git(["log", "-5", "--format=%h%x09%ci%x09%s"])
    .out.split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, date, ...rest] = line.split("\t");
      return { sha, date, subject: rest.join("\t") };
    });

  return {
    generatedAt: new Date().toISOString(),
    head,
    short,
    branch,
    upstream: upstream || null,
    ahead,
    behind,
    dirtyCount: dirty.length,
    dirty,
    commits,
    verify: latestVerify(),
    deploy: latestDeploy(),
    trust: trustStage(),
  };
};

const toMarkdown = (s) => {
  const lines = [];
  lines.push(`- 采集时间：\`${s.generatedAt}\``);
  lines.push(
    `- 采集时 HEAD：\`${s.short}\`（分支 \`${s.branch}\`，上游 \`${s.upstream || "未设置"}\`${
      s.ahead === null ? "" : `，ahead ${s.ahead} / behind ${s.behind}`
    }）`
  );
  lines.push(
    `- 工作树：${s.dirtyCount} 个改动${
      s.dirtyCount
        ? `（${s.dirty.slice(0, 8).join("、")}${s.dirtyCount > 8 ? " …" : ""}）`
        : "（干净）"
    }`
  );
  if (s.verify) {
    const commit = s.verify.gitCommit
      ? `\`${String(s.verify.gitCommit).slice(0, 7)}\``
      : "无锚点（环境失败？）";
    const detail = s.verify.error
      ? s.verify.error
      : `mode=\`${s.verify.mode}\` ok=\`${s.verify.ok}\` commit=${commit}${
          s.verify.failed.length ? `；失败步骤：${s.verify.failed.join("、")}` : "；无失败步骤"
        }`;
    lines.push(`- 本地最新验证：\`artifacts/${s.verify.name}\` ${detail}`);
  } else {
    lines.push("- 本地最新验证：未找到 `artifacts/verify-*.json`（可能尚未跑或不在本机）");
  }
  lines.push("- 最近提交：");
  for (const commit of s.commits) {
    lines.push(`  - \`${commit.sha}\` ${commit.date} ${commit.subject}`);
  }
  if (s.deploy.length > 0) {
    lines.push(
      `- 最近部署证据：${s.deploy.map((item) => `\`artifacts/${item.name}\``).join("、")}`
    );
  }
  lines.push(`- 信任阶段：\`${s.trust.stage ?? "?"}\` ${s.trust.stageName ?? ""}`.trimEnd());
  lines.push("- 线上锚点：本机不采集（需 SSH）；核对命令见 `docs/HANDOFF.md` §0。");
  return lines.join("\n");
};

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const state = snapshot();

if (doCheck) {
  if (!fs.existsSync(HANDOFF)) {
    console.error("缺少 docs/HANDOFF.md；先运行 node scripts/handoff-status.mjs --write");
    process.exit(2);
  }
  const text = fs.readFileSync(HANDOFF, "utf8");
  const match = text.match(/<!-- head=([0-9a-f]{7,40}) branch=([^\s]+) generated=([^\s]+) -->/);
  if (!match) {
    console.error("docs/HANDOFF.md 未找到 `<!-- head=... branch=... generated=... -->` 标记");
    process.exit(2);
  }
  const recordedHead = match[1];
  const recordedBranch = match[2];
  if (recordedBranch !== state.branch) {
    console.error(`HANDOFF 分支过期：记录 ${recordedBranch}，现场 ${state.branch}`);
    console.error("运行 node scripts/handoff-status.mjs --write 刷新");
    process.exit(1);
  }
  const isAncestor = git(["merge-base", "--is-ancestor", recordedHead, "HEAD"]).ok;
  if (!isAncestor) {
    console.error(`HANDOFF 记录的 HEAD ${recordedHead} 已不在当前分支历史中（被重写或回退）`);
    console.error("运行 node scripts/handoff-status.mjs --write 刷新");
    process.exit(1);
  }
  const behindCount = Number(git(["rev-list", "--count", `${recordedHead}..HEAD`]).out || "0");
  if (behindCount > MAX_STALE_COMMITS) {
    console.error(`HANDOFF 落后现场 ${behindCount} 个提交（阈值 ${MAX_STALE_COMMITS}）`);
    console.error("运行 node scripts/handoff-status.mjs --write 刷新");
    process.exit(1);
  }
  console.log(
    `HANDOFF 与现场同分支（记录 ${recordedHead}，现场 ${state.short}，落后 ${behindCount} 个提交，阈值 ${MAX_STALE_COMMITS}）`
  );
  process.exit(0);
}

if (doWrite) {
  if (!fs.existsSync(HANDOFF)) {
    console.error("缺少 docs/HANDOFF.md；先创建文档与 HANDOFF:STATE 区块");
    process.exit(2);
  }
  const text = fs.readFileSync(HANDOFF, "utf8");
  const pattern = new RegExp(`${escapeRe(BEGIN)}[\\s\\S]*?${escapeRe(END)}`);
  if (!pattern.test(text)) {
    console.error("docs/HANDOFF.md 缺少 HANDOFF:STATE 区块标记");
    process.exit(2);
  }
  const block = [
    BEGIN,
    `<!-- head=${state.short} branch=${state.branch} generated=${state.generatedAt} -->`,
    toMarkdown(state),
    END,
  ].join("\n");
  fs.writeFileSync(HANDOFF, text.replace(pattern, block), "utf8");
  console.log(`已刷新 docs/HANDOFF.md 状态区块（HEAD=${state.short} 分支=${state.branch}）`);
  process.exit(0);
}

if (asJson) {
  console.log(JSON.stringify(state, null, 2));
} else {
  console.log(toMarkdown(state));
}
