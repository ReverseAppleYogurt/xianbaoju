#!/usr/bin/env node
/**
 * check-audit-drift.mjs 可证伪负测（对应 docs/ci-suggestions.md #60）。
 * 在临时目录构造 npm audit JSON 与 package-lock 夹具，spawnSync 运行判定器，
 * 覆盖 clean / dev-only-drift / prod-blocking 与各类 fail-closed 异常输入。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(here, "check-audit-drift.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auditdriftneg-"));
let pass = 0;
let total = 0;

const cleanReport = () => ({
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
  },
  vulnerabilities: {},
});

const makeLock = (packages = {}) => ({
  name: "audit-drift-fixture",
  lockfileVersion: 3,
  packages: { "": { name: "audit-drift-fixture" }, ...packages },
});

const makeVuln = (severity, nodes, extra = {}) => ({
  name: "minimatch",
  severity,
  isDirect: false,
  via: [
    {
      source: 1100000,
      name: "minimatch",
      dependency: "minimatch",
      title: `${severity} advisory in minimatch`,
      url: "https://github.com/advisories/GHSA-p9q2-3w37-w9wr",
      severity,
      range: ">=11.0.0 <11.0.25",
    },
  ],
  effects: [],
  range: "11.0.0 - 11.0.24",
  nodes,
  fixAvailable: true,
  ...extra,
});

const writeJson = (dir, rel, value) => {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
    "utf8"
  );
};

function runCase(label, files, verify, opts = {}) {
  total++;
  const dir = path.join(tmp, `case-${total}`);
  fs.mkdirSync(dir, { recursive: true });
  if (files.full !== undefined) writeJson(dir, "artifacts/audit-full.json", files.full);
  if (files.prod !== undefined) writeJson(dir, "artifacts/audit-prod.json", files.prod);
  if (files.lock !== undefined) writeJson(dir, "package-lock.json", files.lock);
  const env = { ...process.env };
  delete env.GITHUB_SHA;
  delete env.GITHUB_STEP_SUMMARY;
  if (opts.env) Object.assign(env, opts.env);
  const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: "utf8", env });
  let out = null;
  try {
    out = JSON.parse(fs.readFileSync(path.join(dir, "artifacts", "audit-drift.json"), "utf8"));
  } catch {
    /* 未产出或非法 JSON */
  }
  const hit = Boolean(
    verify({ status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", out, dir })
  );
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status})`);
  if (hit) pass++;
  else console.log(`${r.stdout || ""}${r.stderr || ""}`.slice(-500));
}

const devNode = "node_modules/eslint/node_modules/minimatch";
const devLock = (extra = {}) =>
  makeLock({ [devNode]: { version: "11.0.10", dev: true }, ...extra });

// 1) clean：全量/生产均无 moderate+。
runCase(
  "clean：full/prod 均 0 → exit0 mode=clean",
  { full: cleanReport(), prod: cleanReport(), lock: makeLock() },
  ({ status, out }) =>
    status === 0 &&
    out?.mode === "clean" &&
    out?.ok === true &&
    out?.mode === "clean" &&
    out?.fullModerateCount === 0 &&
    out?.prodModerateAndAbove === 0 &&
    out?.humanActionRequired === false
);

// 2) full 仅 low（节点 dev=true）→ 忽略 low，仍 clean。
runCase(
  "full 仅 low（节点 dev=true）→ exit0 mode=clean",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("low", [devNode]) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) =>
    status === 0 && out?.mode === "clean" && out?.fullModerateCount === 0 && out?.ok === true
);

// 3) dev-only-drift：moderate 命中节点 dev=true + prod 0 → exit0，告警、advisory、summary。
runCase(
  "dev-only-drift：moderate 命中 dev=true 且 prod 0 → exit0 + advisory + summary",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("moderate", [devNode]) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, stdout, out, dir }) => {
    const summaryFile = path.join(dir, "step-summary.md");
    const summary = fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "";
    return (
      status === 0 &&
      out?.mode === "dev-only-drift" &&
      out?.ok === true &&
      out?.humanActionRequired === true &&
      out?.auditLevel === "moderate" &&
      out?.fullModerateCount === 1 &&
      Array.isArray(out?.devOnlyAdvisories) &&
      out.devOnlyAdvisories.length === 1 &&
      out.devOnlyAdvisories[0].package === "minimatch" &&
      Array.isArray(out.devOnlyAdvisories[0].via) &&
      out.devOnlyAdvisories[0].via.length === 1 &&
      out.devOnlyAdvisories[0].via[0].url.includes("GHSA-") &&
      typeof out?.generatedAt === "string" &&
      typeof out?.checkedAt === "string" &&
      out?.gitCommit === "" &&
      stdout.includes("::warning title=dev-only-advisory-drift::") &&
      !stdout.includes("::error::") &&
      summary.includes("GHSA-p9q2-3w37-w9wr") &&
      summary.includes("dev-only-advisory-drift") &&
      summary.includes("升级")
    );
  },
  { env: { GITHUB_STEP_SUMMARY: "step-summary.md" } }
);

// 4) full 有 high 但节点 dev=true + prod 0 → exit0 dev-only-drift。
runCase(
  "dev-only-drift：full high 节点 dev=true 且 prod 0 → exit0 dev-only-drift",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("high", [devNode]) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) =>
    status === 0 &&
    out?.mode === "dev-only-drift" &&
    out?.ok === true &&
    out?.fullModerateCount === 1
);

// 5) prod 有 moderate → exit1 prod-blocking。
runCase(
  "prod-blocking：prod 有 moderate（metadata+条目）→ exit1",
  {
    full: cleanReport(),
    prod: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: {
        minimatch: {
          severity: "moderate",
          isDirect: true,
          via: ["GHSA-p9q2-3w37-w9wr"],
          range: "*",
          nodes: ["node_modules/minimatch"],
          fixAvailable: true,
        },
      },
    },
    lock: devLock({ "node_modules/minimatch": { version: "3.1.5", dev: true } }),
  },
  ({ status, stdout, out }) =>
    status === 1 &&
    out?.mode === "prod-blocking" &&
    out?.ok === false &&
    out?.prodModerateAndAbove > 0 &&
    Array.isArray(out?.blockingReasons) &&
    out.blockingReasons.length > 0 &&
    stdout.includes("::error::")
);

// 6) full 节点 dev=false 但 prod 0 → exit1（fail-closed，防不一致夹具放行）。
runCase(
  "prod-blocking：full 节点 dev=false 且 prod 0 → exit1 fail-closed",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("moderate", [devNode]) },
    },
    prod: cleanReport(),
    lock: makeLock({ [devNode]: { version: "11.0.10", dev: false } }),
  },
  ({ status, out }) =>
    status === 1 &&
    out?.mode === "prod-blocking" &&
    out?.ok === false &&
    out?.devOnlyAdvisories?.length === 0
);

// 7a) full 节点不在 lock → exit1。
runCase(
  "prod-blocking：full 节点不在 package-lock packages → exit1",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: {
        minimatch: makeVuln("moderate", ["node_modules/ghost/node_modules/minimatch"]),
      },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

// 7b) full 节点数组为空 / 缺失 → exit1。
runCase(
  "prod-blocking：full 条目的 nodes 为空数组 → exit1",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("moderate", []) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

runCase(
  "prod-blocking：full 条目缺 nodes 字段 → exit1",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: {
        minimatch: {
          severity: "moderate",
          isDirect: false,
          via: [],
          range: "*",
          fixAvailable: true,
        },
      },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

// 8) full JSON 语法错误 → exit1。
runCase(
  "prod-blocking：full JSON 语法错误 → exit1",
  { full: "{ not valid json", prod: cleanReport(), lock: devLock() },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

// 9) full 含 error → exit1。
runCase(
  "prod-blocking：full JSON 含 error 字段 → exit1",
  {
    full: { error: { code: "ENETUNREACH", summary: "network failure" } },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

// 10) prod 含 error → exit1。
runCase(
  "prod-blocking：prod JSON 含 error 字段 → exit1",
  {
    full: cleanReport(),
    prod: { error: { code: "ECONNRESET", summary: "audit endpoint unreachable" } },
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

// 11) 缺文件（full / prod / lock）→ exit1。
runCase(
  "prod-blocking：缺 audit-full.json → exit1",
  { prod: cleanReport(), lock: devLock() },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：缺 audit-prod.json → exit1",
  { full: cleanReport(), lock: devLock() },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：缺 package-lock.json（即使 clean）→ exit1",
  { full: cleanReport(), prod: cleanReport() },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

// 12) 校验器独立复核补漏（2026-12-30）：空锁文件 / 非数字计数 / 未知 severity 必须 fail-closed。
runCase(
  "prod-blocking：0 字节空 package-lock.json（即使 clean）→ exit1",
  { full: cleanReport(), prod: cleanReport(), lock: "" },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：prod metadata moderate=null 强制数字校验 → exit1",
  {
    full: cleanReport(),
    prod: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: null, high: 0, critical: 0, total: 0 },
      },
      vulnerabilities: {},
    },
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  'prod-blocking：prod metadata high="0" 字符串不当作 0 → exit1',
  {
    full: cleanReport(),
    prod: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: "0", critical: 0, total: 0 },
      },
      vulnerabilities: {},
    },
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：prod vulnerabilities 条目缺 severity → exit1",
  {
    full: cleanReport(),
    prod: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
      },
      vulnerabilities: { minimatch: { nodes: ["node_modules/minimatch"] } },
    },
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：full vulnerabilities 条目 severity 未知 → exit1",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("weird", [devNode]) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：prod 缺 metadata.vulnerabilities → exit1",
  {
    full: cleanReport(),
    prod: { vulnerabilities: {} },
    lock: devLock(),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking"
);

runCase(
  "prod-blocking：prod high 非 0 → exit1",
  {
    full: cleanReport(),
    prod: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: { severity: "high", nodes: ["node_modules/minimatch"] } },
    },
    lock: devLock({ "node_modules/minimatch": { version: "3.1.5", dev: true } }),
  },
  ({ status, out }) => status === 1 && out?.mode === "prod-blocking" && out?.ok === false
);

runCase(
  "dev-only-drift：GITHUB_STEP_SUMMARY 写失败仍 exit0",
  {
    full: {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 },
      },
      vulnerabilities: { minimatch: makeVuln("moderate", [devNode]) },
    },
    prod: cleanReport(),
    lock: devLock(),
  },
  ({ status, stdout, out }) =>
    status === 0 &&
    out?.mode === "dev-only-drift" &&
    out?.ok === true &&
    stdout.includes("::warning title=dev-only-advisory-drift::"),
  { env: { GITHUB_STEP_SUMMARY: "." } }
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
