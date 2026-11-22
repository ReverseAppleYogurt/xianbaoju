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

function runCase(label, mutate, wantExit, wantRule) {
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
    (wantExit === 2
      ? true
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
  2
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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
