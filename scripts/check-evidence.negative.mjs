import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROJ = path.resolve(here, "..");
const script = path.join(here, "check-evidence.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evneg-"));
let pass = 0;
let total = 0;

// 与 check-evidence.mjs 的 16 个必需步骤一致。
const STEPS = [
  "build-context",
  "constraints",
  "theme-guard",
  "theme-guard-negative",
  "prod-config",
  "format",
  "lint",
  "typecheck",
  "test",
  "build",
  "smoke",
  "contract",
  "e2e-security",
  "e2e-account",
  "e2e-theme",
  "e2e-reset-password",
];
const base = () => ({
  mode: "full",
  ok: true,
  summary: { total: STEPS.length, passed: STEPS.length, failed: 0, skipped: 0 },
  steps: STEPS.map((id) => ({ id, status: "pass", exitCode: 0 })),
  // #41 第 2 项起 check-evidence.mjs 要求起止 HEAD 双锚；正向基线必须带齐，
  // 否则「基线完整证据包 exit=0」会被双锚缺失误伤，check-guards 连带假红。
  // 下面 7 个负向用例不变，断言不放宽。
  environment: { gitCommit: "deadbeef", startedHead: "deadbeef", endedHead: "deadbeef" },
});

function run(label, mutate, wantExit, hint) {
  total++;
  const file = path.join(tmp, `verify-20261122-00000${total}.json`);
  const value = mutate(base());
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  // --file 走 resolve(ROOT, ...)，传相对路径避免 Windows 盘符差异。
  const rel = path.relative(PROJ, file).replaceAll("\\", "/");
  const r = spawnSync(process.execPath, [script, `--file=${rel}`, "--expect-commit=deadbeef"], {
    cwd: PROJ,
    encoding: "utf8",
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const hit = r.status === wantExit && (!hint || out.includes(hint));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, hint=${hint ?? "-"})`);
  if (hit) pass++;
  else if (!hint || !out.includes(hint)) console.log(out.slice(-300));
}

run("基线完整证据包 exit=0", (v) => v, 0, "结果：PASS");
run("mode=only 被抓", (v) => ({ ...v, mode: "only" }), 1, 'mode="only"');
run(
  "summary.skipped=1 被抓",
  (v) => ({ ...v, summary: { ...v.summary, skipped: 1 } }),
  1,
  "summary.skipped"
);
run("少一个步骤被抓", (v) => ({ ...v, steps: v.steps.slice(0, -1) }), 1, "步骤数不符");
run(
  "某步 exitCode=1 被抓",
  (v) => ({ ...v, steps: v.steps.map((s, i) => (i === 3 ? { ...s, exitCode: 1 } : s)) }),
  1,
  "未通过"
);
run(
  "gitCommit 锚点不一致被抓",
  (v) => ({ ...v, environment: { gitCommit: "badc0de" } }),
  1,
  "锚点不一致"
);
run("0 字节证据包被抓", () => "", 1, "0 字节");
run("顶层数组被抓", () => [], 1, "顶层不是 JSON 对象");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
