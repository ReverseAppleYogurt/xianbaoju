import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const node = process.execPath;
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-tt-nav-evidence.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ttneg-"));

function mirror() {
  const d = path.join(tmp, `case-${fs.readdirSync(tmp).length}`);
  fs.mkdirSync(path.join(d, "e2e"), { recursive: true });
  fs.mkdirSync(path.join(d, "docs"), { recursive: true });
  fs.mkdirSync(path.join(d, "artifacts", "tt-ab-valid"), { recursive: true });
  fs.writeFileSync(
    path.join(d, "e2e", "home.spec.ts"),
    [
      'test("站内软导航：点频道链接不会落到错误页", async ({ page, errors }) => {',
      '  await page.goto("/");',
      '  const chan = page.locator(".chan-bar a").first();',
      "  await chan.click();",
      '  await page.waitForURL("**/c/**", { timeout: 15_000 });',
      "  expect(errors).toEqual([]);",
      "});",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(d, "docs", "BUG经验录.md"),
    `### 10.2 TT\n\n- **结论**：默认强制 TT 下，首屏 SSR / 软导航两路径的拦截状态见 artifacts/tt-ab-valid/summary.txt，适用范围已声明。\n`
  );
  fs.writeFileSync(path.join(d, "docs", "ci-suggestions.md"), "# 建议单\n");
  fs.writeFileSync(path.join(d, "artifacts", "tt-ab-valid", "HEAD.txt"), "abc1234\n");
  fs.writeFileSync(
    path.join(d, "artifacts", "tt-ab-valid", "tt-off.log"),
    "ANCHOR HEAD=abc1234 GROUP=off\n"
  );
  fs.writeFileSync(
    path.join(d, "artifacts", "tt-ab-valid", "tt-on.log"),
    "ANCHOR HEAD=abc1234 GROUP=on\n"
  );
  return d;
}

function runJson(d) {
  let out = "";
  let code = 0;
  try {
    out = execFileSync(node, [script, "--json", "--root", d], { encoding: "utf8" });
  } catch (e) {
    out = e.stdout || "";
    code = e.status || 1;
  }
  let verdict = null;
  try {
    verdict = JSON.parse(out);
  } catch {
    /* ignore */
  }
  return { code, out, verdict };
}

function rowOf(verdict, id) {
  return verdict?.rows?.find((r) => r.id === id) || null;
}

let pass = 0;
let total = 0;

// 0) 基线：未 mutate 的最小仓库必须全 OK（否则 harness 自身不可信，负向PASS可能假绿）
{
  total++;
  const { code, verdict } = runJson(mirror());
  const ok = code === 0 && verdict?.ok === true;
  console.log(`${ok ? "PASS" : "FAIL"} 基线未改动全 OK (exit=${code})`);
  if (!ok) console.log(JSON.stringify(verdict));
  if (ok) pass++;
}

function run(label, mutate, expectId) {
  total++;
  const d = mirror();
  mutate(d);
  const { code, verdict, out } = runJson(d);
  const row = rowOf(verdict, expectId);
  // 精确断言：目标行必须 ok=false，且整体 exit=1；不能再靠「任意行 false」误判
  const hit = code === 1 && row && row.ok === false && verdict?.ok === false;
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${code}, ${expectId}.ok=${row?.ok})`);
  if (hit) pass++;
  else console.log(out.slice(0, 300));
}

run(
  "软导航哨兵被删被抓",
  (d) =>
    fs.writeFileSync(
      path.join(d, "e2e", "home.spec.ts"),
      `test("硬导航", async ({ page }) => { await page.goto("/"); });\n`
    ),
  "soft-nav-e2e"
);
run(
  "TT 结论缺证据路径被抓（保留范围，隔离变量）",
  (d) =>
    fs.writeFileSync(
      path.join(d, "docs", "BUG经验录.md"),
      `### 10.2 TT\n\n- **结论**：默认强制 TT 安全，首屏 SSR / 软导航两路径正常渲染，适用范围已声明。\n`
    ),
  "tt-conclusion-evidence"
);
run(
  "A/B 两日志 HEAD 不一致被抓",
  (d) =>
    fs.writeFileSync(
      path.join(d, "artifacts", "tt-ab-valid", "tt-on.log"),
      "ANCHOR HEAD=deadbeef GROUP=on\n"
    ),
  "tt-ab-evidence"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
