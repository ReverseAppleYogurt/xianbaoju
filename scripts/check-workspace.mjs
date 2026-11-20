#!/usr/bin/env node
/**
 * 工作区前置自检（只读，不写任何文件）。
 *
 * 背景：docs/BUG经验录.md 15.1/15.2 —— C 盘 0 可用时 write_to_file 报成功但写 0 字节；
 * 中文文件名会写 0 字节并幽灵重建。本脚本把这些坑变成可机器读的硬检查。
 *
 * 用法：
 *   node scripts/check-workspace.mjs              # 检查主项目工作区
 *   node scripts/check-workspace.mjs --json       # 机器读
 *   node scripts/check-workspace.mjs --out <file> # 结果落盘
 *
 * 退出码：0 = 全部通过；1 = 有阻断项。只判定、不修复。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;

const rows = [];
const add = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });

// 1) 磁盘余量：Windows 用 Get-PSDrive，POSIX 用 df。取失败不阻断（环境差异大）。
// Windows 下必须走临时 .ps1 文件：内联 -Command 的 C#/引号会被外层 shell 破坏（BUG经验录 15.3）。
let freeGB = null;
try {
  if (process.platform === "win32") {
    const tmp = path.join(os.tmpdir(), `check-workspace-${process.pid}.ps1`);
    fs.writeFileSync(tmp, "(Get-PSDrive -Name C).Free / 1GB\r\n", "ascii");
    try {
      const s = execFileSync(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tmp],
        {
          encoding: "utf8",
        }
      );
      freeGB = Number(s.trim());
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } else {
    const s = execFileSync("df", ["-PB1", "."], { encoding: "utf8" });
    const parts = s.trim().split(/\s+/);
    freeGB = Number(parts[parts.length - 2]) / 1073741824;
  }
} catch {
  freeGB = null;
}
if (freeGB === null) add("disk", true, "无法读取磁盘余量（环境差异，不阻断）");
else add("disk", freeGB >= 2, `可用 ${freeGB.toFixed(2)} GB（阈值 2 GB）`);

// 2) 关键产出文件非空（证据 / 配置 / 数据入口）
const critical = ["package.json", "constraints.json", "docs/INDEX.md", "scripts/verify.mjs"];
for (const rel of critical) {
  const p = path.join(root, rel);
  let size = 0;
  try {
    size = fs.statSync(p).size;
  } catch {
    /* 缺失按 0 处理 */
  }
  add(`file:${rel}`, size > 100, size === 0 ? "文件缺失或 0 字节" : `${size} B`);
}

// 3) 中文文件名 .md 必须非空（15.2：中文名会被写成 0 字节幽灵文件）
const cjkMd = /[\u4e00-\u9fa5].*\.md$/i;
let ghosts = 0;
let chineseMdCount = 0;
const walk = (dir, depth = 0) => {
  if (depth > 3) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === ".git" || e.name === "node_modules" || e.name === ".next") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, depth + 1);
    else if (cjkMd.test(e.name)) {
      chineseMdCount++;
      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        /* ignore */
      }
      if (size === 0) ghosts++;
    }
  }
};
walk(root);
add("no-ghost-md", ghosts === 0, `中文名 .md 共 ${chineseMdCount} 个，其中 0 字节 ${ghosts} 个`);

// 4) 仓库状态快照（HEAD + porcelain），只打印不判定清洁度（并发会话常驻改动属预期）
let head = "unknown";
let dirty = "unknown";
const gitCandidates = [
  process.env.GIT_BIN,
  "git",
  "C:\\Users\\Administrator\\.workbuddy\\binaries\\PortableGit\\versions\\1.3.0\\cmd\\git.exe",
].filter(Boolean);
for (const git of gitCandidates) {
  try {
    head = execFileSync(git, ["-C", root, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    dirty = execFileSync(git, ["-C", root, "status", "--porcelain"], { encoding: "utf8" })
      .trim()
      .split(/\n/)
      .filter(Boolean).length;
    break;
  } catch {
    /* 尝试下一个候选 */
  }
}
if (head === "unknown") head = "git-unavailable";
add("git-snapshot", true, `HEAD=${head} dirty=${dirty}（快照，不判定）`);

const failed = rows.filter((r) => !r.ok);
const verdict = { ok: failed.length === 0, failed: failed.length, rows };
const text = asJson
  ? JSON.stringify(verdict, null, 2)
  : rows.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.id.padEnd(28)} ${r.detail}`).join("\n") +
    `\n\n结果：${verdict.ok ? "PASS" : "FAIL"}（failed=${verdict.failed}）`;

console.log(text);
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text + "\n");
}
process.exit(verdict.ok ? 0 : 1);
