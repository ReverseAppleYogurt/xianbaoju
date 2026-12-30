#!/usr/bin/env node
/**
 * 依赖审计漂移分类判定器（对应 docs/ci-suggestions.md #60，2026-12-30 人类批准 ea848d4）。
 *
 * 只读分类器，零第三方依赖；不降 audit-level（固定 moderate 口径），不放宽生产阻断：
 *  1) 生产审计判据（硬阻断）：audit-prod.json 的 metadata.vulnerabilities
 *     moderate+high+critical 必须全为 0，且 vulnerabilities 对象中无 moderate+ 条目。
 *  2) 全量审计判据：audit-full.json 中所有 moderate+ 条目（low/info 忽略）的每个
 *     nodes[] 路径必须在 package-lock.json 的 packages[node] 存在且 dev === true。
 *     任一节点缺失 / 不在 lock / dev !== true → fail-closed 判非 dev（prod-blocking）。
 * 任一日志缺失、JSON 解析失败、含 error 字段、缺必要结构 → fail-closed prod-blocking。
 *
 * 模式：
 *  - prod-blocking：ok=false，exit 1，打印 ::error::
 *  - dev-only-drift：ok=true，exit 0，humanActionRequired=true，打印 ::warning:: 并写 step summary
 *  - clean：ok=true，exit 0
 *
 * 用法：
 *   node scripts/check-audit-drift.mjs
 *   node scripts/check-audit-drift.mjs --audit-full artifacts/audit-full.json \
 *     --audit-prod artifacts/audit-prod.json --lock package-lock.json \
 *     --out artifacts/audit-drift.json [--root <dir>] [--commit <sha>]
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

const argv = process.argv.slice(2);

function argValue(flag, fallback = "") {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
}

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    "用法: node scripts/check-audit-drift.mjs [--audit-full <path>] [--audit-prod <path>] " +
      "[--lock <path>] [--out <path>] [--root <dir>] [--commit <sha>]\n" +
      "  --audit-full  默认 artifacts/audit-full.json\n" +
      "  --audit-prod  默认 artifacts/audit-prod.json\n" +
      "  --lock        默认 package-lock.json\n" +
      "  --out         默认 artifacts/audit-drift.json\n" +
      "  --root        相对路径解析基准，默认当前工作目录\n" +
      "  --commit      gitCommit 锚点（GITHUB_SHA 优先）"
  );
  process.exit(0);
}

const root = resolve(argValue("--root", process.cwd()));
const absPath = (p) => (isAbsolute(p) ? p : resolve(root, p));
const fullPath = absPath(argValue("--audit-full", "artifacts/audit-full.json"));
const prodPath = absPath(argValue("--audit-prod", "artifacts/audit-prod.json"));
const lockPath = absPath(argValue("--lock", "package-lock.json"));
const outPath = absPath(argValue("--out", "artifacts/audit-drift.json"));
const gitCommit = process.env.GITHUB_SHA || argValue("--commit", "") || "";

const MODERATE_PLUS = new Set(["moderate", "high", "critical"]);
const KNOWN_SEVERITIES = new Set(["info", "low", "moderate", "high", "critical"]);
const PROD_KEYS = ["moderate", "high", "critical"];

const severityOf = (entry) =>
  entry && typeof entry.severity === "string" ? entry.severity.toLowerCase() : "";

/** 读取并校验 npm audit --json 报告的公共结构；任何异常都返回 fail-closed 原因。 */
function readAuditReport(file, label) {
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, reason: `${label} 缺失或不可读：${file}（${err.code || err.message}）` };
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `${label} 不是合法 JSON：${file}（${err.message}）` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return { ok: false, reason: `${label} 顶层不是对象（fail-closed）` };
  if (data.error)
    return {
      ok: false,
      reason: `${label} 含 error 字段（fail-closed）：${JSON.stringify(data.error).slice(0, 200)}`,
    };
  const metaVulns = data.metadata && data.metadata.vulnerabilities;
  if (!metaVulns || typeof metaVulns !== "object" || Array.isArray(metaVulns))
    return { ok: false, reason: `${label} 缺 metadata.vulnerabilities（fail-closed）` };
  if (
    !data.vulnerabilities ||
    typeof data.vulnerabilities !== "object" ||
    Array.isArray(data.vulnerabilities)
  )
    return { ok: false, reason: `${label} 缺 vulnerabilities 对象（fail-closed）` };
  return { ok: true, data };
}

/** 把 npm audit 的 via 归一成可审计摘要；字符串 via 表示传递链上的包名。 */
function summarizeVia(via) {
  if (!Array.isArray(via)) return [];
  return via.map((item) => {
    if (typeof item === "string")
      return { source: "package", title: item, url: "", severity: "", range: "" };
    if (item && typeof item === "object")
      return {
        source: item.source ?? "",
        title: item.title ?? item.name ?? "",
        url: item.url ?? "",
        severity: typeof item.severity === "string" ? item.severity : "",
        range: item.range ?? "",
      };
    return { source: "", title: String(item), url: "", severity: "", range: "" };
  });
}

const blockingReasons = [];
let prodModerateAndAbove = 0;
let fullModerateCount = 0;
const devOnlyAdvisories = [];

function unknownSeverityEntries(vulnerabilities) {
  const out = [];
  for (const [name, entry] of Object.entries(vulnerabilities)) {
    const sev = severityOf(entry);
    if (!KNOWN_SEVERITIES.has(sev)) out.push({ name, severity: sev || "(missing)" });
  }
  return out;
}

// 生产审计判据：metadata moderate+ 全 0 且 vulnerabilities 对象无 moderate+ 条目。
const prodReport = readAuditReport(prodPath, "生产审计");
if (!prodReport.ok) {
  blockingReasons.push(prodReport.reason);
} else {
  const meta = prodReport.data.metadata.vulnerabilities;
  let metaSum = 0;
  let metaValid = true;
  for (const key of PROD_KEYS) {
    const n = meta[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      metaValid = false;
      blockingReasons.push(
        `生产审计 metadata.vulnerabilities.${key} 缺失或非非负整数（fail-closed）`
      );
    } else {
      metaSum += n;
    }
  }
  const prodUnknown = unknownSeverityEntries(prodReport.data.vulnerabilities);
  for (const hit of prodUnknown)
    blockingReasons.push(
      `生产审计 vulnerabilities.${hit.name} severity=${hit.severity} 未知/缺失（fail-closed）`
    );
  const prodHits = Object.entries(prodReport.data.vulnerabilities)
    .filter(([, entry]) => MODERATE_PLUS.has(severityOf(entry)))
    .map(([name, entry]) => ({ name, severity: severityOf(entry) }));
  prodModerateAndAbove = Math.max(metaSum, prodHits.length);
  if (!metaValid || prodUnknown.length > 0)
    prodModerateAndAbove = Math.max(prodModerateAndAbove, 1);
  if (metaSum > 0)
    blockingReasons.push(`生产审计 metadata.vulnerabilities moderate+ 合计 ${metaSum}（必须为 0）`);
  for (const hit of prodHits)
    blockingReasons.push(
      `生产审计 vulnerabilities.${hit.name} severity=${hit.severity}（必须为 0）`
    );
}

// package-lock.json：无论是否命中，缺失/空文件/解析失败/缺 packages 一律 fail-closed。
let lockPackages = null;
let lockRaw = null;
try {
  lockRaw = readFileSync(lockPath, "utf8");
} catch (err) {
  blockingReasons.push(`package-lock.json 缺失或不可读：${lockPath}（${err.code || err.message}）`);
}
if (lockRaw !== null) {
  try {
    const lockData = JSON.parse(lockRaw);
    if (
      !lockData ||
      !lockData.packages ||
      typeof lockData.packages !== "object" ||
      Array.isArray(lockData.packages)
    )
      blockingReasons.push("package-lock.json 缺 packages 对象（fail-closed）");
    else lockPackages = lockData.packages;
  } catch (err) {
    blockingReasons.push(`package-lock.json 不是合法 JSON：${err.message}`);
  }
  if (lockRaw.length === 0) blockingReasons.push("package-lock.json 为空文件（fail-closed）");
}

// 全量审计判据：moderate+ 条目的每个 node 都必须在 lock 中 dev === true。
const fullReport = readAuditReport(fullPath, "全量审计");
if (!fullReport.ok) {
  blockingReasons.push(fullReport.reason);
} else {
  const fullUnknown = unknownSeverityEntries(fullReport.data.vulnerabilities);
  for (const hit of fullUnknown)
    blockingReasons.push(
      `全量审计 vulnerabilities.${hit.name} severity=${hit.severity} 未知/缺失（fail-closed）`
    );
  const entries = Object.entries(fullReport.data.vulnerabilities).filter(([, entry]) =>
    MODERATE_PLUS.has(severityOf(entry))
  );
  fullModerateCount = entries.length;
  for (const [name, entry] of entries) {
    const nodes = entry.nodes;
    const reasons = [];
    let devOnly = true;
    if (!Array.isArray(nodes) || nodes.length === 0) {
      devOnly = false;
      reasons.push(`全量审计 vulnerabilities.${name} 缺 nodes 或 nodes 为空（无法证明 dev-only）`);
    }
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (typeof node !== "string" || !node) {
        devOnly = false;
        reasons.push(`全量审计 vulnerabilities.${name} 含非法 node 路径（fail-closed）`);
        continue;
      }
      if (!lockPackages || !Object.prototype.hasOwnProperty.call(lockPackages, node)) {
        devOnly = false;
        reasons.push(
          `全量审计 vulnerabilities.${name} 节点 ${node} 不在 package-lock.json packages 中（共用/未知依赖，fail-closed）`
        );
        continue;
      }
      const lockEntry = lockPackages[node];
      if (!lockEntry || lockEntry.dev !== true) {
        devOnly = false;
        reasons.push(
          `全量审计 vulnerabilities.${name} 节点 ${node} 的 lock dev !== true（非 dev-only，fail-closed）`
        );
      }
    }
    if (devOnly) {
      devOnlyAdvisories.push({
        package: name,
        severity: severityOf(entry),
        range: entry.range ?? "",
        isDirect: entry.isDirect === true,
        fixAvailable: entry.fixAvailable ?? false,
        nodes: [...nodes],
        via: summarizeVia(entry.via),
      });
    } else {
      blockingReasons.push(...reasons);
    }
  }
}

let mode = "clean";
let ok = true;
let exitCode = 0;
if (blockingReasons.length > 0) {
  mode = "prod-blocking";
  ok = false;
  exitCode = 1;
} else if (fullModerateCount > 0) {
  mode = "dev-only-drift";
} else {
  mode = "clean";
}
const humanActionRequired = mode !== "clean";
const now = new Date().toISOString();

const result = {
  generatedAt: now,
  checkedAt: now,
  gitCommit,
  auditLevel: "moderate",
  mode,
  ok,
  prodModerateAndAbove,
  fullModerateCount,
  devOnlyAdvisories,
  blockingReasons,
  humanActionRequired,
  evidence: {
    auditFull: fullPath,
    auditProd: prodPath,
    lock: lockPath,
    out: outPath,
  },
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

const ghsaOf = (advisory) => {
  const found = new Set();
  for (const item of advisory.via) {
    for (const text of [item.url, item.title]) {
      const m = String(text || "").match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
      if (m) found.add(m[0]);
    }
  }
  return [...found];
};

const upgradeHint = (advisory) => {
  const fix = advisory.fixAvailable;
  if (fix && typeof fix === "object" && fix.name && fix.version)
    return `npm install ${fix.name}@${fix.version} 或加 overrides 固定到修复版本`;
  return "按 GHSA 升级到修复版本，或用作用域 overrides 固定到修复版本";
};

function buildSummaryMarkdown() {
  const lines = [
    "### ⚠️ dev-only-advisory-drift（仅开发依赖外部 advisory 漂移）",
    "",
    `- 判定模式：\`${mode}\`（audit-level=moderate 口径，不降 audit-level）`,
    `- 生产依赖 moderate+：${prodModerateAndAbove}（生产硬阻断判据仍为 0）`,
    `- 全量 moderate+ 命中：${fullModerateCount}，全部 nodes 在 package-lock.json 中 dev=true`,
    "",
    "| 包 | 严重级 | 区间 | GHSA | 直接依赖 | 建议升级 |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const advisory of devOnlyAdvisories) {
    const ghsas = ghsaOf(advisory).join(", ") || "见 via";
    lines.push(
      `| ${advisory.package} | ${advisory.severity} | ${advisory.range} | ${ghsas} | ${
        advisory.isDirect ? "是" : "否"
      } | ${upgradeHint(advisory)} |`
    );
  }
  lines.push("");
  lines.push(
    "> 仅 dev 依赖命中：不阻断生产，但需人工复核并按上表升级/override；生产依赖或共用依赖命中仍硬阻断。"
  );
  return lines.join("\n");
}

console.log(
  `[audit-drift] mode=${mode} ok=${ok} prodModerateAndAbove=${prodModerateAndAbove} fullModerateCount=${fullModerateCount} advisories=${devOnlyAdvisories.length}`
);
for (const advisory of devOnlyAdvisories)
  console.log(
    `  - dev-only ${advisory.package} ${advisory.severity} ${advisory.range} nodes=${advisory.nodes.join(",")} ${
      ghsaOf(advisory).join(",") || ""
    }`
  );
for (const reason of blockingReasons) console.log(`  - blocking: ${reason}`);
console.log(`[audit-drift] 证据写入 ${outPath}`);

if (mode === "dev-only-drift") {
  const brief = devOnlyAdvisories
    .map(
      (a) =>
        `${a.package}(${a.severity} ${a.range}; ${ghsaOf(a).join(",") || "via"}): ${upgradeHint(a)}`
    )
    .join(" | ");
  console.log(
    `::warning title=dev-only-advisory-drift::${fullModerateCount} 条 moderate+ 告警全部命中 dev=true 依赖，生产审计为 0；不阻断但需人工复核升级：${brief}`
  );
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${buildSummaryMarkdown()}\n`, "utf8");
    } catch (err) {
      console.log(`[audit-drift] 写入 GITHUB_STEP_SUMMARY 失败（不影响退出码）：${err.message}`);
    }
  }
} else if (mode === "prod-blocking") {
  console.log(
    `::error::审计漂移判定 prod-blocking（fail-closed）：${blockingReasons.slice(0, 6).join("；")}`
  );
}

process.exit(exitCode);
