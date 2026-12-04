#!/usr/bin/env node
/**
 * Workflow shell 语法门禁（2026-12-04 CD here-doc 事故后新增）。
 *
 * 根因复盘：cd.yml 的 run: | 块里 here-doc 结束标记多缩进 2 空格，
 * YAML 块标量把它原样带进生成的 shell 脚本，bash 不认顶格结束符，
 * CD 在解析阶段 exit 2，且所有既有门禁全绿。
 *
 * 做法：扫描 .github/workflows/*.{yml,yaml} 的每个 run: | / run: > 块，
 * 按 YAML 块标量规则还原缩进，替换 GitHub 表达式占位后跑 `bash -n`。
 * 只做语法检查，不执行任何命令；bash 路径可用 BASH_PATH 覆盖（本机 Windows 用 Git Bash）。
 *
 * 用法：node scripts/check-workflow-shell.mjs [--dir <workflows>] [--out <json>]
 * 退出码：0 = 全部块语法通过；1 = 有语法错误或找不到任何块（fail-closed）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const root = process.cwd();
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};
const workflowsDir = path.resolve(root, valueOf("--dir") || path.join(".github", "workflows"));
const outFile = valueOf("--out")
  ? path.resolve(root, valueOf("--out"))
  : path.join(root, "artifacts", "workflow-shell.json");
const bash = process.env.BASH_PATH || "bash";

/** 还原一个 run: | 块为真实 shell 文本；block scalar 的公共缩进是 run 行缩进 + 2。 */
function extractBlocks(text, file) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)run:\s*[|>][-+]?\s*$/);
    if (!match) continue;
    const runIndent = match[1].length;
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === "") {
        body.push("");
        continue;
      }
      const spaces = line.length - line.trimStart().length;
      if (spaces <= runIndent) break;
      body.push(line);
    }
    while (body.length && body[body.length - 1] === "") body.pop();
    const indent = runIndent + 2;
    const script =
      body
        .map((line) => {
          if (line === "") return "";
          const spaces = line.length - line.trimStart().length;
          return line.slice(Math.min(indent, spaces));
        })
        .join("\n") + "\n";
    blocks.push({ file, line: i + 1, script });
    i = j - 1;
  }
  return blocks;
}

const failures = [];
const results = [];
let blocks = [];

if (!fs.existsSync(workflowsDir)) {
  failures.push(`workflows 目录不存在：${workflowsDir}`);
} else {
  const files = fs
    .readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  for (const name of files) {
    const file = path.join(workflowsDir, name);
    blocks.push(...extractBlocks(fs.readFileSync(file, "utf8"), name));
  }
  if (blocks.length === 0) failures.push("未找到任何 run: | 块，语法门禁未生效（fail-closed）");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-shell-"));
  try {
    blocks.forEach((block, index) => {
      // GitHub 在写脚本前先替换表达式；语法检查只关心 shell 结构。
      const script = block.script.replace(/\$\{\{[^}]*\}\}/g, "GH_EXPR");
      const target = path.join(tmp, `block-${index}.sh`);
      fs.writeFileSync(target, script, "utf8");
      const r = spawnSync(bash, ["-n", target], { encoding: "utf8" });
      const stderr = (r.stderr || "").trim();
      // Git Bash 对「末尾未闭合的 here-doc」只打 warning 且 exit 0；
      // 这类警告与 2026-12-04 的 CD 事故同源，必须等同语法错误处理。
      const syntaxWarning = /here-document.*delimited by end-of-file|unexpected end of file/.test(
        stderr
      );
      const ok = r.status === 0 && !syntaxWarning;
      results.push({ file: block.file, line: block.line, ok, stderr });
      if (!ok) failures.push(`${block.file}:${block.line} bash -n exit=${r.status} ${stderr}`);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const verdict = {
  ok: failures.length === 0,
  bash,
  workflowsDir,
  checkedAt: new Date().toISOString(),
  blockCount: blocks.length,
  failures,
  results,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(verdict, null, 2)}\n`, "utf8");

if (!verdict.ok) {
  console.error(`[workflow-shell] FAIL\n${failures.map((f) => ` - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(
  `[workflow-shell] PASS：${verdict.blockCount} 个 run 块语法通过（bash -n），证据 ${outFile}`
);
