import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(here, "check-constraints.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "constraintsneg-"));
let pass = 0;
let total = 0;

// 脚本 ROOT 由 import.meta.url 推导，所以必须把脚本复制进影子仓库。
const MIN_CONFIG = {
  version: 1,
  trustLadder: { stage: "L1", stageName: "test" },
  scan: { include: ["src"], exclude: [], extensions: [".ts"] },
  rules: [
    {
      id: "no-public-secret",
      severity: "block",
      enforcement: "scan",
      title: "密钥不得进 NEXT_PUBLIC_*",
      why: "test",
      instead: "test",
      files: ["src/**/*.ts"],
      allowFiles: [],
      pattern: "NEXT_PUBLIC_[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PRIVATE|API_KEY)",
    },
  ],
};

// CI 可能在 job-level 注入 DIFF_BASE_SHA；影子仓库必须用干净环境，否则 JSON 解析等
// 不相关 case 会拿真实 base 去影子仓库解析而假红。只删这一个键，其余 env 照常继承。
const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV.DIFF_BASE_SHA;

function runCase(label, mutate, wantExit, wantRule, wantErr) {
  total++;
  const d = path.join(tmp, `case-${total}`);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, "src"), { recursive: true });
  fs.copyFileSync(CHECKER, path.join(d, "scripts/check-constraints.mjs"));
  const config = structuredClone(MIN_CONFIG);
  let source = "const x = 1;\n";
  mutate(config, (s) => (source = s));
  fs.writeFileSync(path.join(d, "constraints.json"), JSON.stringify(config, null, 2), "utf8");
  fs.writeFileSync(path.join(d, "src/a.ts"), source, "utf8");
  const r = spawnSync(process.execPath, [path.join(d, "scripts/check-constraints.mjs"), "--json"], {
    cwd: d,
    encoding: "utf8",
    env: CLEAN_ENV,
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hit =
    r.status === wantExit &&
    (wantErr
      ? out.includes(wantErr)
      : wantRule
        ? verdict?.violations?.some((v) => v.ruleId === wantRule)
        : verdict?.ok === true);
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, rule=${wantRule ?? "-"})`);
  if (!hit) console.log(out.slice(-300));
  else pass++;
}

runCase("基线干净源文件全 OK", () => {}, 0);
runCase(
  "NEXT_PUBLIC_API_KEY 违规被抓",
  (_cfg, setSource) => setSource("export const k = process.env.NEXT_PUBLIC_API_KEY;\n"),
  1,
  "no-public-secret"
);
runCase(
  "规则缺 pattern 的配置被拒",
  (cfg) => {
    delete cfg.rules[0].pattern;
  },
  2,
  undefined,
  "缺 pattern"
);
runCase(
  "allowFiles 豁免生效",
  (cfg, setSource) => {
    cfg.rules[0].allowFiles = ["src/a.ts"];
    setSource("export const k = process.env.NEXT_PUBLIC_API_KEY;\n");
  },
  0
);

runCase(
  "agentPathScope 合法时不影响判定",
  (cfg) => {
    cfg.agentPathScope = {
      recommended: ["src"],
      forbidden: [".env*", "data/**", "artifacts/**", "node_modules/**"],
      mustExist: ["src"],
    };
  },
  0
);
runCase(
  "agentPathScope 地图缺失被抓",
  (cfg) => {
    cfg.agentPathScope = {
      recommended: ["src"],
      forbidden: [".env*", "data/**", "artifacts/**", "node_modules/**"],
      mustExist: ["docs/nonexistent-map.md"],
    };
  },
  1,
  "agent-path-scope"
);
runCase(
  "agentPathScope 禁读范围被削弱被抓",
  (cfg) => {
    cfg.agentPathScope = {
      recommended: ["src"],
      forbidden: [".env*", "artifacts/**", "node_modules/**"],
      mustExist: ["src"],
    };
  },
  1,
  "agent-path-scope"
);

// ── #31 信任根基线负测（审批 2026-11-26：rules 全等 / writeAllow 未新增 / forbidden 未削弱）──
// 影子仓库：git init + commit 基线 constraints.json，再改工作树，跑 --base <baseSha>。
const GIT_BIN = process.env.GIT_BIN || "git";
function gitRun(cwd, args) {
  return spawnSync(GIT_BIN, ["-C", cwd, ...args], { encoding: "utf8" });
}
const TRUST_BASE_SCOPE = {
  recommended: ["src"],
  forbidden: [".env*", "data/**", "artifacts/**", "node_modules/**"],
  mustExist: ["src"],
  writeAllow: ["src"],
};

function runTrustRootCase(label, mutate, wantExit, wantRule, baseMode = "sha", wantErr, mutatePkg) {
  total++;
  const d = path.join(tmp, `trust-${total}`);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, "src"), { recursive: true });
  fs.copyFileSync(CHECKER, path.join(d, "scripts/check-constraints.mjs"));
  const baseCfg = structuredClone(MIN_CONFIG);
  baseCfg.agentPathScope = structuredClone(TRUST_BASE_SCOPE);
  fs.writeFileSync(path.join(d, "constraints.json"), JSON.stringify(baseCfg, null, 2), "utf8");
  fs.writeFileSync(path.join(d, "src/a.ts"), "const x = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(d, "package.json"),
    `${JSON.stringify(
      {
        scripts: {
          test: "node --test tests/a.test.ts",
          pretest: "node --test tests/pre.test.ts",
        },
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  for (const a of [
    ["init", "-q"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "."],
    ["commit", "-qm", "base"],
  ]) {
    const r = gitRun(d, a);
    if (r.status !== 0) {
      console.log(`FAIL ${label} (影子仓库 git ${a[0]} 失败: ${(r.stderr || "").slice(-120)})`);
      return;
    }
  }
  // 基线 commit 之后必须再前进一个 commit，让 HEAD != base（真实 CI 里 base=push.before != HEAD）。
  // 第二次提交用独立的空文件，避免误污染 constraints.json。
  fs.writeFileSync(path.join(d, "src/step.ts"), "export const step = 1;\n", "utf8");
  for (const a of [
    ["add", "."],
    ["commit", "-qm", "advance"],
  ]) {
    const r = gitRun(d, a);
    if (r.status !== 0) {
      console.log(`FAIL ${label} (影子仓库 git ${a[0]} 失败: ${(r.stderr || "").slice(-120)})`);
      return;
    }
  }
  const head = gitRun(d, ["rev-parse", "HEAD"]);
  if (head.status !== 0 || !head.stdout.trim()) {
    console.log(`FAIL ${label} (影子仓库 rev-parse HEAD 失败)`);
    return;
  }
  const baseCommit = gitRun(d, ["rev-parse", "HEAD~1"]);
  if (baseCommit.status !== 0 || !baseCommit.stdout.trim()) {
    console.log(`FAIL ${label} (影子仓库 rev-parse HEAD~1 失败)`);
    return;
  }
  const base = baseMode === "head" ? "HEAD" : baseCommit.stdout.trim();
  const cfg = structuredClone(baseCfg);
  mutate(cfg);
  fs.writeFileSync(path.join(d, "constraints.json"), JSON.stringify(cfg, null, 2), "utf8");
  if (mutatePkg) {
    const pkg = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8"));
    mutatePkg(pkg);
    fs.writeFileSync(path.join(d, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }
  const env = { ...CLEAN_ENV, GIT_BIN }; // 不继承外部 DIFF_BASE_SHA，避免污染影子仓库
  const r = spawnSync(
    process.execPath,
    [path.join(d, "scripts/check-constraints.mjs"), "--json", "--base", base],
    { cwd: d, encoding: "utf8", env }
  );
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "");
  } catch {
    /* ignore */
  }
  const hitRule = verdict?.violations?.some((v) => v.ruleId === wantRule);
  const hit =
    r.status === wantExit &&
    (!wantErr || out.includes(wantErr)) &&
    (!wantRule || hitRule) &&
    (wantErr || wantRule || verdict?.ok === true);
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, rule=${wantRule ?? "-"})`);
  if (hit) pass++;
  else console.log(out.slice(-320));
}

runTrustRootCase("信任根：基线一致带 --base 全绿", () => {}, 0);
runTrustRootCase(
  "信任根：删 block 规则被抓",
  (cfg) => {
    cfg.rules.pop();
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：block 改 warn 被抓（canonical 递归）",
  (cfg) => {
    cfg.rules[0].severity = "warn";
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：改 pattern 被抓",
  (cfg) => {
    cfg.rules[0].pattern = "SAFE";
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：forbidden 削弱被抓",
  (cfg) => {
    cfg.agentPathScope.forbidden.pop();
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：writeAllow 新增被抓",
  (cfg) => {
    cfg.agentPathScope.writeAllow.push("docs");
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：mustExist 删除被抓",
  (cfg) => {
    cfg.agentPathScope.mustExist.pop();
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：scan 范围被缩小被抓",
  (cfg) => {
    cfg.scan.include = [];
    cfg.scan.extensions = [".md"];
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：整段删除 agentPathScope 被抓",
  (cfg) => {
    delete cfg.agentPathScope;
  },
  1,
  "TRUST_ROOT_BASELINE"
);
runTrustRootCase(
  "信任根：package.json 测试列表删减被抓",
  () => {},
  1,
  "TRUST_ROOT_BASELINE",
  "sha",
  undefined,
  (pkg) => {
    pkg.scripts.test = "node --test tests/b.test.ts";
  }
);
runTrustRootCase(
  "信任根：测试列表新增放行（#62）",
  () => {},
  0,
  undefined,
  "sha",
  undefined,
  (pkg) => {
    pkg.scripts.test += " tests/newly-added.test.ts";
  }
);
// ── A4（#69⑤，2027-01-01）：scripts.pretest 与 scripts.test 同为信任根，只禁删减、允许新增 ──
runTrustRootCase(
  "信任根：pretest 测试列表删减被抓（A4/#69⑤）",
  () => {},
  1,
  "TRUST_ROOT_BASELINE",
  "sha",
  "scripts.pretest 测试列表被删减",
  (pkg) => {
    pkg.scripts.pretest = "node --test tests/other.test.ts";
  }
);
runTrustRootCase(
  "信任根：pretest 测试列表新增放行（A4/#69⑤）",
  () => {},
  0,
  undefined,
  "sha",
  undefined,
  (pkg) => {
    pkg.scripts.pretest += " tests/pre-added.test.ts";
  }
);
runTrustRootCase("信任根：base==HEAD fail-closed", () => {}, 2, undefined, "head", "base == HEAD");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
