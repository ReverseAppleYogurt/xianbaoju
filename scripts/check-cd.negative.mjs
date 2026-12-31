import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * check-cd.mjs 的负向自测入口。
 * 判定器把全部 _BAD_ 反例内置在 --self-test 里（内存样本，不写临时文件）；
 * 这里负责：
 *   1) 执行 --self-test 并把被捕获的用例数转成 check-guards.mjs 可核验的计数格式；
 *   2) #63 (2026-12-31)：对判定器本体做源码级变异（删 windowVerdict 的
 *      superseded-anchor 分支 / 把 skip 改回 reject / 翻转 runWindowMode 的
 *      反向祖先探测方向 / 把 ANCHOR_AT 解析断言回退为旧行首形式），
 *      被变异的副本必须让 --self-test 或真实 --window 或全量检查变红。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check-cd.mjs");
const total = [];
const passed = [];
const record = (id, ok, detail) => {
  total.push(id);
  if (ok) passed.push(id);
  console.log(`${ok ? "PASS" : "FAIL"} ${id.padEnd(32)} ${detail}`);
};

// 1) 判定器自带 --self-test（含 #63 新增 WINDOW / DEPLOY 反例）。
const r = spawnSync(process.execPath, [checker, "--self-test"], { encoding: "utf8" });
const out = `${r.stdout || ""}${r.stderr || ""}`;
process.stdout.write(out);
const m = out.match(/反例\s*(\d+)\/(\d+)\s*被正确捕获/);
const caught = m ? Number(m[1]) : 0;
const totalCases = m ? Number(m[2]) : 0;
record(
  "self-test",
  r.status === 0 && totalCases > 0 && caught === totalCases,
  `反例 ${caught}/${totalCases} 被正确捕获`
);

// 2) 源码级变异：改判定器 → --self-test 必须红。
const checkerSrc = readFileSync(checker, "utf8");
const SELFTEST_MUTATIONS = [
  [
    "mutation-verdict-branch-removed",
    (s) => s.replace("shaIsAncestorOfLast === true", 'shaIsAncestorOfLast === "never"'),
  ],
  [
    "mutation-verdict-skip-to-reject",
    (s) =>
      s.replace(
        'decision: "skip", reason: "superseded-anchor"',
        'decision: "reject", reason: "superseded-anchor"'
      ),
  ],
];
for (const [id, mutate] of SELFTEST_MUTATIONS) {
  const tmp = path.join(here, `check-cd.negative.tmp-${id}.mjs`);
  try {
    writeFileSync(tmp, mutate(checkerSrc), "utf8");
    const rr = spawnSync(process.execPath, [tmp, "--self-test"], { encoding: "utf8" });
    record(id, rr.status !== 0, `变异后 --self-test 退出码=${rr.status}（必须非 0）`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// 3) #63 变异③：翻转 runWindowMode 反向祖先探测方向 → 真实 --window 必须红。
// 用临时 git 仓库构造「锚点 B 已包含目标 A」的场景：--window <B> <A> 应 skip；
// 变异副本把探测改回 forward 方向后同一输入必须 reject（exit 2）。
const GIT = process.env.GIT_BIN || "git";
const gitIn = (cwd, args) => {
  const rr = spawnSync(GIT, args, { cwd, encoding: "utf8" });
  if (rr.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${rr.stderr || rr.error}`);
  return (rr.stdout || "").trim();
};
let repo = null;
try {
  repo = mkdtempSync(path.join(tmpdir(), "xbj-cd-negative-"));
  gitIn(repo, ["init"]);
  gitIn(repo, ["config", "user.email", "negative@example.invalid"]);
  gitIn(repo, ["config", "user.name", "negative"]);
  writeFileSync(path.join(repo, "a.txt"), "a\n", "utf8");
  gitIn(repo, ["add", "a.txt"]);
  gitIn(repo, ["commit", "-m", "a"]);
  const shaA = gitIn(repo, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(repo, "a.txt"), "b\n", "utf8");
  gitIn(repo, ["commit", "-am", "b"]);
  const shaB = gitIn(repo, ["rev-parse", "HEAD"]);
  const good = spawnSync(process.execPath, [checker, "--window", shaB, shaA], {
    cwd: repo,
    encoding: "utf8",
  });
  const goodOut = good.stdout || "";
  record(
    "window-superseded-skip-live",
    good.status === 0 && goodOut.includes("decision=skip") && goodOut.includes("superseded-anchor"),
    `--window <锚点B> <旧SHA A> 退出码=${good.status}（期望 0 + decision=skip）`
  );
  const tmp = path.join(here, "check-cd.negative.tmp-window.mjs");
  try {
    writeFileSync(
      tmp,
      checkerSrc.replace(
        'gitRead(["merge-base", "--is-ancestor", sha, last], cwd)',
        'gitRead(["merge-base", "--is-ancestor", last, sha], cwd)'
      ),
      "utf8"
    );
    const bad = spawnSync(process.execPath, [tmp, "--window", shaB, shaA], {
      cwd: repo,
      encoding: "utf8",
    });
    record(
      "mutation-window-probe-flipped",
      bad.status !== 0,
      `变异后退出码=${bad.status}（必须非 0）`
    );
  } finally {
    rmSync(tmp, { force: true });
  }
} catch (err) {
  record("window-live-probe", false, `live 窗口测试环境失败：${err.message}`);
} finally {
  if (repo) rmSync(repo, { recursive: true, force: true });
}

// 4) #63 fix2 变异④：把 check-cd.mjs 的 ANCHOR_AT 解析断言回退为旧行首形式
//    `s/^DEPLOYED_AT_UTC=//p`（真实锚点是单行 `HEAD=... DEPLOYED_AT_UTC=...`，
//    该形式永远匹配不到）→ 其余断言不变，判定器必须因 deploy-cron-anchor-guard
//    找不到新解析 needle 而非 0 退出。
{
  const tmp = path.join(here, "check-cd.negative.tmp-anchor-at.mjs");
  try {
    writeFileSync(
      tmp,
      checkerSrc.replace(
        "sed -n 's/^HEAD=.* DEPLOYED_AT_UTC=\\\\([^ ]\\\\{1,\\\\}\\\\).*/\\\\1/p'",
        "sed -n 's/^DEPLOYED_AT_UTC=//p'"
      ),
      "utf8"
    );
    const bad = spawnSync(process.execPath, [tmp], { encoding: "utf8" });
    record(
      "mutation-anchor-at-parse-reverted",
      bad.status !== 0,
      `变异后退出码=${bad.status}（必须非 0）`
    );
  } finally {
    rmSync(tmp, { force: true });
  }
}

// 5) #63 fix3 变异⑤：从 scheduled-deploy.sh 副本去掉 ANCHOR_SHA/ANCHOR_AT
//    赋值行尾的 || true（锚点文件缺失时 set -euo pipefail 会让解析管道非零
//    退出并使脚本直接 exit 2，违背守卫注释「锚点缺失按无守卫处理 fail-open」）
//    → 判定器的两条解析 needle 不再匹配，check-cd.mjs 全量检查必须红。
{
  const deploySrc = readFileSync(path.join(here, "..", "deploy", "scheduled-deploy.sh"), "utf8");
  const mutated = deploySrc
    .replace(" | awk '{print $1}' || true)", " | awk '{print $1}')")
    .replace(" | head -n 1 || true)", " | head -n 1)");
  const stripped =
    mutated !== deploySrc &&
    mutated.split("|| true)").length === deploySrc.split("|| true)").length - 2;
  const tmp = mkdtempSync(path.join(tmpdir(), "xbj-cd-negative-fix3-"));
  try {
    mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    mkdirSync(path.join(tmp, "deploy"), { recursive: true });
    mkdirSync(path.join(tmp, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(tmp, "scripts", "check-cd.mjs"), checkerSrc, "utf8");
    writeFileSync(
      path.join(tmp, ".github", "workflows", "cd.yml"),
      readFileSync(path.join(here, "..", ".github", "workflows", "cd.yml"), "utf8"),
      "utf8"
    );
    writeFileSync(
      path.join(tmp, "deploy", "cd-sudoers.conf"),
      readFileSync(path.join(here, "..", "deploy", "cd-sudoers.conf"), "utf8"),
      "utf8"
    );
    writeFileSync(path.join(tmp, "deploy", "scheduled-deploy.sh"), mutated, "utf8");
    const bad = spawnSync(process.execPath, [path.join(tmp, "scripts", "check-cd.mjs")], {
      encoding: "utf8",
    });
    record(
      "mutation-anchor-parse-tail-stripped",
      stripped && bad.status !== 0,
      `去掉 || true 后退出码=${bad.status}（必须非 0）`
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`结果: ${passed.length}/${total.length} 被正确捕获`);
process.exit(passed.length === total.length ? 0 : 1);
