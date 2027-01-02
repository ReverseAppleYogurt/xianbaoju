/**
 * 会话声明门禁（scripts/check-session-declaration.mjs）回归：
 * 1) 解析器行为（缺字段 / 空值 / 改名绕过）；2) 目录判定（日期切分 / 豁免 / 无 artifacts SKIP）；
 * 3) 本机存在 artifacts/ 时跑真实扫描（CI 无 artifacts 自动 skip）——这是门禁的强制接线点。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REQUIRED_FIELDS,
  EXEMPT_DIRS,
  DEFAULT_GATE_DATE,
  dirDate,
  parseDeclaration,
  declarationProblems,
  evaluateArtifacts,
} from "../scripts/check-session-declaration.mjs";

const DECL = [
  "# 会话声明",
  "",
  "- 角色: Root",
  "- 允许写入路径: scripts/、docs/、artifacts/",
  "- 验收命令: npm test",
  "- 证据落盘位置: artifacts/demo-20270201/",
  "- 经验依据: BUG经验录 第 94 章",
].join("\n");

test("必需字段清单包含五项", () => {
  assert.deepEqual(REQUIRED_FIELDS, [
    "角色",
    "允许写入路径",
    "验收命令",
    "证据落盘位置",
    "经验依据",
  ]);
  assert.equal(EXEMPT_DIRS.has("screens"), true);
  assert.equal(EXEMPT_DIRS.has("agent-tasks"), true);
  assert.equal(DEFAULT_GATE_DATE, 20270102);
});

test("dirDate 解析 -YYYYMMDD 后缀", () => {
  assert.equal(dirDate("user-perf-20270101"), 20270101);
  assert.equal(dirDate("today-links-20270102"), 20270102);
  assert.equal(dirDate("screens"), null);
  assert.equal(dirDate("task-2027010"), null);
});

test("parseDeclaration：齐备 → 无问题", () => {
  assert.deepEqual(declarationProblems(DECL), []);
});

test("parseDeclaration：缺字段 / 空值 / 改名绕过都识别", () => {
  const noRole = DECL.replace(/^[-*] 角色:.*\r?\n/m, "");
  assert.deepEqual(declarationProblems(noRole), ["缺字段: 角色"]);

  const emptyRole = DECL.replace("角色: Root", "角色: ");
  assert.deepEqual(declarationProblems(emptyRole), ["字段无内容: 角色"]);

  const alias = DECL.replace("角色:", "职责:");
  assert.deepEqual(declarationProblems(alias), ["缺字段: 角色"]);
});

test("parseDeclaration：markdown 标题不算字段值，缺的照实报", () => {
  const text = ["## 角色", "Reader", "", "- 验收命令: node scripts/x.mjs"].join("\n");
  // 「## 角色」是标题不是「角色: 值」行 → 角色仍算缺失；文本未写的经验依据同样缺失
  assert.deepEqual(declarationProblems(text), [
    "缺字段: 角色、允许写入路径、证据落盘位置、经验依据",
  ]);
  const bullets = [
    "* 角色: Reader",
    "* 验收命令: npm test",
    "* 允许写入路径: docs/",
    "* 证据落盘位置: artifacts/x/",
    "* 经验依据: 第 94 章",
  ].join("\n");
  assert.deepEqual(declarationProblems(bullets), []);
});

type FixtureTree = Record<string, Record<string, string> | undefined>;

function makeArtifacts(tree: FixtureTree) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdecl-test-"));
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

test("evaluateArtifacts：无 artifacts 目录 → no-artifacts SKIP", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdecl-empty-"));
  try {
    const v = evaluateArtifacts(path.join(root, "artifacts"));
    assert.equal(v.ok, true);
    assert.equal(v.mode, "no-artifacts");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluateArtifacts：日期切分 + 豁免 + 缺声明判定", () => {
  const { root, artifactsDir } = makeArtifacts({
    "task-a-20270201": { "session-declaration.md": DECL },
    "task-b-20270201": { "evidence.md": "# 无声明" },
    "task-legacy-20260101": { "evidence.md": "# 旧" },
    undated: { "evidence.md": "# 无日期后缀" },
    screens: { "s.png": "x" },
    "agent-tasks": { "c1.json": "{}" },
  });
  try {
    const v = evaluateArtifacts(artifactsDir);
    assert.equal(v.mode, "scan");
    assert.equal(v.ok, false);
    assert.deepEqual(v.checked, ["task-a-20270201/"]);
    assert.deepEqual(v.failures, ["task-b-20270201/: 缺 session-declaration.md"]);
    assert.equal(
      v.skipped.some((s) => s.startsWith("task-legacy-20260101/")),
      true
    );
    assert.equal(
      v.skipped.some((s) => s.startsWith("undated/")),
      true
    );
    assert.equal(
      v.skipped.some((s) => s.startsWith("screens/")),
      true
    );
    assert.equal(
      v.skipped.some((s) => s.startsWith("agent-tasks/")),
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluateArtifacts：gateDate 可调，旧目录在更低门禁下变强制", () => {
  const { root, artifactsDir } = makeArtifacts({
    "task-20260101": { "evidence.md": "# 无声明" },
  });
  try {
    assert.equal(evaluateArtifacts(artifactsDir, 20200101).ok, false);
    assert.equal(evaluateArtifacts(artifactsDir, DEFAULT_GATE_DATE).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("真实 artifacts/ 扫描：本机任务目录必须声明齐备（CI 无 artifacts 时 skip）", () => {
  const repoArtifacts = path.resolve(fileURLToPath(new URL("../artifacts", import.meta.url)));
  if (!fs.existsSync(repoArtifacts)) {
    assert.ok(true, "无 artifacts 目录（干净 runner / CI）→ SKIP");
    return;
  }
  const v = evaluateArtifacts(repoArtifacts);
  assert.equal(
    v.ok,
    true,
    `artifacts 任务目录声明不齐：${v.failures.join("; ")}（修复方式：补 session-declaration.md，五字段见 scripts/check-session-declaration.mjs 头注释）`
  );
});
