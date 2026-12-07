#!/usr/bin/env node
/**
 * 蓝绿部署磁盘预检护栏（ci-suggestions #46）。
 *
 * 只读检查 deploy/scheduled-deploy.sh：
 * - MIN_FREE_GB 默认 12，且最终闸门引用该变量而非写死的 3GB；
 * - 可用空间低于阈值时先清 build cache 与 dangling images，再重新测一次；
 * - image prune 不带 -a/--all，也不退化成 docker system prune；
 * - 清理命令位于 docker compose build 之前。
 *
 * 用法：node scripts/check-deploy-preflight.mjs [--file <path>] [--json] [--out <file>]
 * 退出码：0 = 全过；1 = 有 FAIL。负测见 check-deploy-preflight.negative.mjs。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const fileIdx = argv.indexOf("--file");
const target =
  fileIdx >= 0 ? path.resolve(argv[fileIdx + 1]) : path.join(ROOT, "deploy", "scheduled-deploy.sh");
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? path.resolve(ROOT, argv[outIdx + 1]) : null;
const asJson = argv.includes("--json");

let src = "";
let readError = "";
try {
  src = fs.readFileSync(target, "utf8");
} catch (err) {
  readError = String(err?.message || err);
}
const lines = src.split(/\r?\n/);
const rows = [];

function check(id, ok, detail) {
  rows.push({ id, ok: Boolean(ok), detail });
}

const DEFAULT_RE = /^MIN_FREE_GB="\$\{MIN_FREE_GB:-([0-9]+)\}"$/m;
const DF_RE = /^\s*free_mb=\$\(df -BM \/ \| awk/;
const GB_FLOOR_RE = /^\s*free_gb=\$\(\( \$\{free_mb:-0\} \/ 1024 \)\)$/;
const GE_RE = /\[\s*"\$\{free_gb:-0\}"\s+-ge\s+"\$MIN_FREE_GB"\s*\]/;
const LT_RE = /\[\s*"\$\{free_gb:-0\}"\s+-lt\s+"\$MIN_FREE_GB"\s*\]/;
const HARD_GE3_RE = /\[\s*"\$\{free_gb:-0\}"\s+-ge\s+3\s*\]/;
const BUILDER_RE = /^\s*docker\s+builder\s+prune\s+-af\b/;
const IMAGE_RE = /^\s*docker\s+image\s+prune\s+-f\b/;
// 兼容两种 root 构建调用：旧的单行 env-file，与 CD 降权后的 root-owned compose
// 参数数组。两种都必须满足「清理在 build 之前」，不能因写法变化而放行。
const BUILD_RE =
  /docker\s+compose\s+(?:--env-file\s+\.env\.local|"\$\{COMPOSE_ARGS\[@\]\}")\s+build\s/;

check("script-readable", !readError, readError || `读取 ${target}`);

const defaultMatch = DEFAULT_RE.exec(src);
check(
  "min-free-gb-default",
  Boolean(defaultMatch) && Number(defaultMatch?.[1]) >= 12,
  `MIN_FREE_GB 默认值=${defaultMatch?.[1] ?? "缺失"}，要求 >= 12`
);

const dfIndexes = lines.flatMap((line, i) => (DF_RE.test(line) ? [i] : []));
check(
  "df-free-probe",
  dfIndexes.length >= 2,
  `df -BM / 出现 ${dfIndexes.length} 次（初始 + 清理后）`
);

const gbFloorIndexes = lines.flatMap((line, i) => (GB_FLOOR_RE.test(line) ? [i] : []));
check(
  "df-gb-floor",
  gbFloorIndexes.length >= 2,
  `free_gb 按 MB 向下折算 GB 出现 ${gbFloorIndexes.length} 次，避免 df -BG 向上取整假绿`
);

const geIdx = lines.findIndex((line) => GE_RE.test(line));
const ltIdx = lines.findIndex((line) => LT_RE.test(line));
const hardGe3Idx = lines.findIndex((line) => HARD_GE3_RE.test(line));
check(
  "threshold-configurable",
  geIdx >= 0 && ltIdx >= 0 && hardGe3Idx < 0,
  `低空间分支=${ltIdx >= 0} / 最终闸门=${geIdx >= 0} / 写死 3GB=${hardGe3Idx >= 0}`
);

const builderIdx = lines.findIndex((line) => BUILDER_RE.test(line));
check("builder-cache-prune", builderIdx >= 0, `docker builder prune -af 行号=${builderIdx + 1}`);

const imageIdx = lines.findIndex((line) => IMAGE_RE.test(line));
const systemPruneIdx = lines.findIndex((line) => /docker\s+system\s+prune/.test(line));
const imageArgs = imageIdx >= 0 ? lines[imageIdx].match(/docker\s+image\s+prune\s+(.*)$/)?.[1] : "";
const destructiveImage = String(imageArgs || "")
  .trim()
  .split(/\s+/)
  .some((token) => /^--?[a-z-]*a/.test(token));
check(
  "conservative-image-prune",
  imageIdx >= 0 && !destructiveImage && systemPruneIdx < 0,
  `image prune 行号=${imageIdx + 1}，带 -a/--all=${destructiveImage}，system prune=${systemPruneIdx >= 0}`
);

const buildIdx = lines.findIndex((line) => BUILD_RE.test(line));
check(
  "prune-before-build",
  builderIdx >= 0 && imageIdx >= 0 && buildIdx > builderIdx && buildIdx > imageIdx,
  `builder=${builderIdx + 1} image=${imageIdx + 1} build=${buildIdx + 1}`
);

const firstDfIdx = dfIndexes[0] ?? -1;
check(
  "prune-after-preflight",
  firstDfIdx >= 0 && builderIdx > firstDfIdx && imageIdx > firstDfIdx,
  `首次 df=${firstDfIdx + 1}，清理必须在其后`
);

const recheckIdx = lines.findIndex((line, i) => i > imageIdx && imageIdx >= 0 && DF_RE.test(line));
check("recheck-after-prune", recheckIdx > imageIdx, `清理后重新测空间行号=${recheckIdx + 1}`);

const gateAfterRecheck = lines.slice(Math.max(0, recheckIdx + 1)).some((line) => GE_RE.test(line));
check(
  "gate-after-recheck",
  recheckIdx >= 0 && gateAfterRecheck,
  "重新测空间后仍需用 MIN_FREE_GB 闸门判定"
);

const failed = rows.filter((row) => !row.ok);
const verdict = {
  ok: failed.length === 0,
  failed: failed.length,
  checks: rows.length,
  file: target,
  rows,
};
const text = asJson
  ? JSON.stringify(verdict, null, 2)
  : `${rows.map((row) => `${row.ok ? "OK  " : "FAIL"} ${row.id.padEnd(24)} ${row.detail}`).join("\n")}\n\n结果: ${rows.length - failed.length}/${rows.length} pass`;
console.log(text);
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(verdict, null, 2)}\n`);
}
process.exit(verdict.ok ? 0 : 1);
