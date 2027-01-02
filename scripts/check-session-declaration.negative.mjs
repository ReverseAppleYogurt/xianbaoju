#!/usr/bin/env node
/**
 * check-session-declaration.mjs 的可证伪负测（check-guards.mjs 自动执行本文件）。
 * 对临时 fixture 跑真实 CLI，逐个变异断言退出码；输出「结果: N/N pass」供 check-guards 核验。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-session-declaration.mjs");

const DECL = [
  "# 会话声明（session-declaration）",
  "",
  "- 角色: Root（Coder 实现 + Validator 独立校验）",
  "- 允许写入路径: scripts/、package.json、docs/、artifacts/",
  "- 验收命令: node scripts/check-session-declaration.mjs 与 npm test",
  "- 证据落盘位置: artifacts/session-declaration-gate-20270102/",
  "- 经验依据: BUG经验录 第 94/132/179 章；EXPERIENCE-INDEX 检索「转链」；全局记忆 a203d409",
  "",
].join("\n");

/** 建 fixture：<root>/artifacts/<name>/[files]，返回 artifacts 目录路径 */
function fixture(tree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdecl-"));
  const artifactsDir = path.join(root, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  for (const [name, files] of Object.entries(tree)) {
    const dir = path.join(artifactsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(files || {})) {
      fs.writeFileSync(path.join(dir, file), content, "utf8");
    }
  }
  return { root, artifactsDir };
}

const run = (root) => spawnSync(process.execPath, [script, `--root=${root}`], { encoding: "utf8" });

const FUTURE_DIR = "task-20270201";
const LEGACY_DIR = "task-20260101";

function baselineTree(extra) {
  return {
    [FUTURE_DIR]: { "session-declaration.md": DECL, "evidence.md": "# ok", ...extra },
    [LEGACY_DIR]: { "evidence.md": "# legacy 无声明" },
    screens: { "shot.png": "x" },
    "agent-tasks": { "c1.json": "{}" },
  };
}

let pass = 0;
let total = 0;
function expect(label, tree, wantExit, mustContain) {
  total++;
  const { root } = fixture(tree);
  const r = run(root);
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const exitOk = r.status === wantExit;
  const textOk = !mustContain || out.includes(mustContain);
  if (exitOk && textOk) {
    pass++;
    console.log(`pass ${label}`);
  } else {
    console.log(
      `FAIL ${label}: exit=${r.status} (want ${wantExit})${textOk ? "" : ` 缺「${mustContain}」`} tail=${out.slice(-220).replace(/\n/g, " | ")}`
    );
  }
  fs.rmSync(root, { recursive: true, force: true });
}

// 1) 正向基线：声明齐备 → 通过
expect("1 合规声明通过", baselineTree(), 0, "1/1 强制任务目录通过");
// 2) 删整个声明文件 → 红
expect(
  "2 删声明文件被拦",
  { [FUTURE_DIR]: { "evidence.md": "# ok" } },
  1,
  "缺 session-declaration.md"
);
// 3) 删单个必填字段 → 红
expect(
  "3 删验收命令字段被拦",
  { [FUTURE_DIR]: { "session-declaration.md": DECL.replace(/^[-*] 验收命令:.*\r?\n/m, "") } },
  1,
  "缺字段: 验收命令"
);
// 4) 字段值留空 → 红
expect(
  "4 字段空值被拦",
  {
    [FUTURE_DIR]: {
      "session-declaration.md": DECL.replace(
        "角色: Root（Coder 实现 + Validator 独立校验）",
        "角色: "
      ),
    },
  },
  1,
  "字段无内容: 角色"
);
// 5) 改字段名绕过（职责: 代替 角色:）→ 红
expect(
  "5 改名字段绕过被拦",
  { [FUTURE_DIR]: { "session-declaration.md": DECL.replace("角色:", "职责:") } },
  1,
  "缺字段: 角色"
);
// 6) 声明换文件名（declaration.md）→ 红
expect(
  "6 改声明文件名被拦",
  { [FUTURE_DIR]: { "declaration.md": DECL } },
  1,
  "缺 session-declaration.md"
);
// 7) legacy 目录（早于门禁日）无声明 → 设计如此，放行
expect("7 legacy 目录放行", baselineTree(), 0, `${LEGACY_DIR}/ (legacy`);
// 8) 豁免目录（screens / agent-tasks）不要求声明
expect("8 豁免目录放行", baselineTree(), 0, "screens/ (豁免");
// 9) 无 artifacts 目录（CI）→ SKIP 通过（9b 单独建空 fixture）
// 10) 多任务目录其一缺声明 → 红
expect(
  "10 混合目录缺一即红",
  {
    ...baselineTree(),
    "task-b-20270201": { "evidence.md": "# no decl" },
  },
  1,
  "task-b-20270201/: 缺 session-declaration.md"
);
// 11) 经验依据留空 → 红（三步第一步的锚不可省）
expect(
  "11 经验依据空值被拦",
  {
    [FUTURE_DIR]: {
      "session-declaration.md": DECL.replace(
        "经验依据: BUG经验录 第 94/132/179 章；EXPERIENCE-INDEX 检索「转链」；全局记忆 a203d409",
        "经验依据: "
      ),
    },
  },
  1,
  "字段无内容: 经验依据"
);

// 第 9 例单独建空 fixture（无 artifacts）
{
  total++;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdecl-empty-"));
  const r = run(root);
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  if (r.status === 0 && out.includes("SKIP")) {
    pass++;
    console.log("pass 9b 空 fixture（无 artifacts 目录）SKIP 通过");
  } else {
    console.log(`FAIL 9b: exit=${r.status} tail=${out.slice(-200)}`);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
