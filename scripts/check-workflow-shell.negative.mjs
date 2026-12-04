import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check-workflow-shell.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wfshneg-"));
let pass = 0;
let total = 0;

function check(label, condition) {
  total++;
  if (condition) {
    pass++;
    console.log(`PASS ${label}`);
  } else {
    console.log(`FAIL ${label}`);
  }
}

const good = `name: T
on: push
jobs:
  t:
    runs-on: ubuntu-latest
    steps:
      - name: ok
        run: |
          echo "\${{ github.sha }}"
          cat <<'REMOTE'
          body
          REMOTE
`;

// 复刻 2026-12-04 的真实事故：结束标记比 run 块基准多 2 空格。
const bad = good.replace("\n          REMOTE\n", "\n            REMOTE\n");

function scenario(name, content) {
  const dir = path.join(tmp, name);
  const wf = path.join(dir, "workflows");
  fs.mkdirSync(wf, { recursive: true });
  if (content !== null) fs.writeFileSync(path.join(wf, "case.yml"), content, "utf8");
  const out = path.join(dir, "out.json");
  const r = spawnSync(process.execPath, [checker, "--dir", wf, "--out", out], {
    encoding: "utf8",
    env: { ...process.env, BASH_PATH: process.env.BASH_PATH || "bash" },
  });
  let verdict = null;
  try {
    verdict = JSON.parse(fs.readFileSync(out, "utf8"));
  } catch {
    /* ignore */
  }
  return { status: r.status, text: `${r.stdout || ""}${r.stderr || ""}`, verdict };
}

// 1) 正向：正确缩进 + GitHub 表达式占位不应误报。
{
  const r = scenario("good", good);
  check(
    "正确缩进的 here-doc 与表达式占位通过",
    r.status === 0 && r.verdict?.ok === true && r.verdict?.blockCount === 1
  );
}

// 2) 负向：结束标记多缩进 2 空格必须被 bash -n 抓到。
{
  const r = scenario("bad", bad);
  check(
    "here-doc 结束标记缩进错误被抓",
    r.status === 1 &&
      r.verdict?.ok === false &&
      /here-document|syntax error/.test(r.text) &&
      /case\.yml:8/.test(r.text)
  );
}

// 3) fail-closed：没有任何 run 块时不能静默绿。
{
  const r = scenario("empty", null);
  check("无 run 块时 fail-closed", r.status === 1 && r.verdict?.ok === false);
}

console.log(`结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
