import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const node = process.execPath;
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-docs-structure.mjs");
const src = path.resolve(here, "..", "docs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docs-neg-"));
const docsDir = path.join(tmp, "docs");
fs.mkdirSync(docsDir);
const bug = fs.readFileSync(path.join(src, "BUG经验录.md"), "utf8");
const sug = fs.readFileSync(path.join(src, "ci-suggestions.md"), "utf8");
let pass = 0;
let fail = 0;

function run(label, mutateBug, mutateSug, expectId) {
  fs.writeFileSync(path.join(docsDir, "BUG经验录.md"), mutateBug(bug));
  fs.writeFileSync(path.join(docsDir, "ci-suggestions.md"), mutateSug(sug));
  let out = "";
  let code = 0;
  try {
    out = execFileSync(node, [script, "--json", "--root", tmp], { encoding: "utf8" });
  } catch (e) {
    out = e.stdout || "";
    code = e.status || 1;
  }
  const hit = code === 1 && out.includes(`"id": "${expectId}"`) && out.includes('"ok": false');
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${code}, expectId=${expectId})`);
  if (hit) pass++;
  else {
    fail++;
    console.log(out.slice(0, 400));
  }
}

const id = (s) => s;
// 1) 重复章号：把「## 二、」再插一次
run(
  "重复章号被抓",
  (b) => b.replace(/^## 二、.*$/m, (m) => `${m}\n## 二、重复章`),
  id,
  "buglog-chapters"
);
// 2) 小节错章：把 1.1 改成 9.1（当前章=一时小节号 9 不属）
run("小节错章被抓", (b) => b.replace(/^### 1\.1 /m, "### 9.1 "), id, "buglog-subsections");
// 3) 建议单重复编号：把 #8 再插一份
run(
  "建议单重复编号被抓",
  (b) => b,
  (s) => s.replace(/^## #8\s.*$/m, (m) => `${m}\n## #8 重复编号 X`),
  "suggestions-numbering"
);
// 4) 行号越界：把某引用行号改成 999999
// 动态取第一条 path:line 引用再放大行号：硬编码 scripts/verify.mjs: 会随并发文档改动失效。
run(
  "行号越界被抓",
  (b) => {
    // line-refs 只校验镜像里真实存在的目标文件；docs/ci-suggestions.md 是运行用例时写入的，
    // 变异它的行号必然触发越界（docs/INDEX.md 等镜像中不存在，会被 checker 正确跳过）。
    const m = b.match(/(docs\/ci-suggestions\.md):(\d+)/);
    return m ? b.replace(m[0], `${m[1]}:999999`) : b;
  },
  id,
  "line-refs"
);
// 5) artifacts/ 存在时引用缺失证据必须判红（证明干净 checkout 的 SKIP 不是永久放过）
run(
  "artifacts 引用缺失被抓",
  (b) => {
    fs.mkdirSync(path.join(tmp, "artifacts"), { recursive: true });
    return b.replace(/^## 一、.*$/m, (m) => `${m}\n\n证据见 artifacts/missing-evidence.txt。`);
  },
  id,
  "artifact-refs"
);

// 6) 百位章号：一百章重复必须被抓（验证 cnToArabic 支持「百」）
run(
  "百位章号重复被抓",
  (b) => `${b}\n## 一百、测试百位章\n\n### 100.1 子节\n\n## 一百、重复百位章\n`,
  id,
  "buglog-chapters"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
