#!/usr/bin/env node
/**
 * Emergency-plan guard (read-only). Verifies the self-heal / integrity-baseline /
 * activity-prune scripts keep their safety properties, and verifies the SOP exists.
 *
 *   node scripts/check-emergency.mjs                 # checks against repo root
 *   node scripts/check-emergency.mjs --self-test    # negative cases must FAIL
 *   node scripts/check-emergency.mjs --root=<dir>   # used by --self-test
 *
 * This script is NOT wired into scripts/verify.mjs: changing STEPS is a change to
 * external-loop decision logic and still needs a per-case human approval.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SELF), "..");
const rootArg = process.argv.find((a) => a.startsWith("--root="));
const ROOT = rootArg ? path.resolve(rootArg.slice("--root=".length)) : DEFAULT_ROOT;
const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
};

const FILES = [
  "deploy/self-heal.sh",
  "deploy/integrity-baseline.sh",
  "deploy/setup-server.sh",
  "scripts/prune-activities.mjs",
  "scripts/auto-prune-activities.mjs",
  "deploy/activities-prune-cron.sh",
  "scripts/push-git-bundle.mjs",
  "docs/INCIDENT-RESPONSE.md",
  "docs/OPENAPI-CJX8.md",
  ".github/workflows/emergency.yml",
];

if (process.argv.includes("--self-test")) {
  const shadow = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-emergency-"));
  const originals = Object.fromEntries(
    FILES.map((f) => [f, fs.readFileSync(path.join(DEFAULT_ROOT, f), "utf8")])
  );
  const restore = () => {
    for (const f of FILES) {
      const p = path.join(shadow, f);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, originals[f], "utf8");
    }
  };
  const run = () => spawnSync(process.execPath, [SELF, `--root=${shadow}`], { encoding: "utf8" });
  const cases = [
    ["self-heal loses flock", "deploy/self-heal.sh", (t) => t.replace("flock -n 9", "true")],
    [
      "self-heal loses clock-rollback guard",
      "deploy/self-heal.sh",
      (t) => t.replace('[ "$now" -lt "$start" ] || ', ""),
    ],
    [
      "self-heal enables reboot by default",
      "deploy/self-heal.sh",
      (t) => t.replace('ALLOW_REBOOT="${ALLOW_REBOOT:-0}"', 'ALLOW_REBOOT="${ALLOW_REBOOT:-1}"'),
    ],
    [
      "integrity baseline missing becomes a pass",
      "deploy/integrity-baseline.sh",
      (t) => t.replace('echo "FAIL no integrity baseline', 'echo "PASS no integrity baseline'),
    ],
    [
      "prune-activities defaults to apply",
      "scripts/prune-activities.mjs",
      (t) => t.replace('process.argv.includes("--apply")', "true"),
    ],
    [
      "auto-prune defaults to apply",
      "scripts/auto-prune-activities.mjs",
      (t) => t.replace('process.argv.includes("--apply")', "true"),
    ],
    [
      "auto-prune loses end_at guard",
      "scripts/auto-prune-activities.mjs",
      (t) => t.replace("end_at IS NOT NULL AND TRIM(end_at) <> ''", "1=1"),
    ],
    [
      "auto-prune clamps retention to 1 day",
      "scripts/auto-prune-activities.mjs",
      (t) => t.replace("Math.max(0,", "Math.max(1,"),
    ],
    [
      "auto-prune treats absent retention env as zero",
      "scripts/auto-prune-activities.mjs",
      (t) => t.replace('envRaw === "" ? NaN', 'envRaw === "" ? 0'),
    ],
    [
      "auto-prune cron loses flock",
      "deploy/activities-prune-cron.sh",
      (t) => t.replace("flock -n 9", "true"),
    ],
    [
      "setup loses activities cron install",
      "deploy/setup-server.sh",
      (t) =>
        t.replace(
          "20 3 * * * root $APP_DIR/deploy/activities-prune-cron.sh",
          "20 3 * * * root true"
        ),
    ],
    [
      "SOP loses human-action section",
      "docs/INCIDENT-RESPONSE.md",
      (t) => t.replaceAll("需人动作", "已删除"),
    ],
  ];
  let caught = 0;
  try {
    for (const [name, target, mutate] of cases) {
      restore();
      const changed = mutate(originals[target]);
      if (changed === originals[target]) throw new Error("mutation did not apply: " + name);
      fs.writeFileSync(path.join(shadow, target), changed, "utf8");
      const r = run();
      const ok = !r.error && r.status !== null && r.status !== 0;
      console.log(
        `${ok ? "PASS" : "FAIL"}  negative: ${name} (exit=${r.status}${r.error ? " spawn-error" : ""})`
      );
      if (ok) caught += 1;
    }
  } finally {
    fs.rmSync(shadow, { recursive: true, force: true });
  }
  console.log(`应急护栏负向用例：${caught}/${cases.length} 被正确捕获`);
  process.exit(caught === cases.length ? 0 : 1);
}

const checks = [];
const check = (name, ok, why) => checks.push({ name, ok: Boolean(ok), why: why || "" });

const heal = read("deploy/self-heal.sh");
const baseline = read("deploy/integrity-baseline.sh");
const prune = read("scripts/prune-activities.mjs");
const autoPrune = read("scripts/auto-prune-activities.mjs");
const pruneCron = read("deploy/activities-prune-cron.sh");
const sop = read("docs/INCIDENT-RESPONSE.md");
const setup = read("deploy/setup-server.sh");
const wf = read(".github/workflows/emergency.yml");
const bundlePush = read("scripts/push-git-bundle.mjs");
const openapiDoc = read("docs/OPENAPI-CJX8.md");

check("self-heal.sh exists", heal.length > 500);
check(
  "self-heal has shebang and strict mode",
  heal.startsWith("#!/usr/bin/env bash") && heal.includes("set -euo pipefail")
);
check("self-heal default is ACTIVE", heal.includes("DEFAULT IS ACTIVE"));
check(
  "self-heal has --dry-run inspection mode",
  heal.includes("--dry-run") && heal.includes("DRY_RUN")
);
check(
  "self-heal uses its own lock",
  heal.includes("flock -n 9") && heal.includes("self-heal.lock")
);
check(
  "self-heal uses its own failure counter",
  heal.includes("self-heal.fails") && !heal.includes("xianbaoju-health-fails")
);
check(
  "self-heal probes nginx + app + container",
  heal.includes("127.0.0.1/") &&
    heal.includes("/api/health") &&
    heal.includes("State.Health.Status")
);
check(
  "CSP loss is a warn, not a restart reason",
  heal.includes("content-security-policy:") &&
    heal.includes("WARN CSP header missing") &&
    heal.includes("NO restart")
);
check(
  "self-heal has per-level cooldown",
  [
    "L1_WINDOW=1800",
    "L1_MAX=2",
    "L2_WINDOW=3600",
    "L2_MAX=1",
    "L3_WINDOW=21600",
    "L3_MAX=1",
    "self-heal.l1",
    "self-heal.l2",
    "self-heal.l3",
  ].every((s) => heal.includes(s))
);
check("self-heal handles clock rollback", heal.includes('"$now" -lt "$start"'));
check(
  "self-heal avoids collection worker flock",
  heal.includes("xianbaoju-worker-main.lock") && heal.includes("xianbaoju-worker-cjx8.lock")
);
check("self-heal re-checks worker before restart", (heal.match(/worker_busy/g) ?? []).length >= 3);
check("self-heal does not leak lock fds to restart child", heal.includes("8>&- 9>&-"));
check(
  "self-heal dry-run writes no cooldown state",
  heal.indexOf('DRY_RUN" -eq 1') < heal.indexOf('record_cool "$L1_FILE"')
);
check(
  "self-heal is tiered L1/L2/L3",
  heal.includes("L1 ACTION: docker compose restart web") &&
    heal.includes("L2 ACTION: docker compose up -d") &&
    heal.includes("L3 ACTION: reboot host")
);
check("L3 reboot is opt-in by default", heal.includes('ALLOW_REBOOT="${ALLOW_REBOOT:-0}"'));
check(
  "L3 needs 3 fails and a pending marker",
  heal.includes('[ "$fails" -ge 3 ]') && heal.includes("self-heal.reboot-pending")
);
check(
  "L3 syncs and logs before reboot",
  heal.includes("sync") && heal.includes("logger -t xianbaoju-self-heal")
);
check("probe checks page latency", heal.includes("time_total") && heal.includes("t < 6"));
check("L2 restarts nginx when CSP missing", heal.includes("systemctl restart nginx"));

check("integrity-baseline.sh exists", baseline.length > 500);
check(
  "baseline has init and default check",
  (baseline.includes('"$MODE" = "init"') || baseline.includes('MODE] = "init"')) &&
    baseline.includes('"check"')
);
check(
  "missing baseline is a FAILURE",
  baseline.includes("FAIL no integrity baseline") && baseline.includes("exit 1")
);
check(
  "malformed baseline is a FAILURE",
  baseline.includes("verify_rc=$?") && baseline.includes("improperly formatted")
);
check("baseline is read-only in check mode", !baseline.includes('rm -f "$APP_DIR'));
check(
  "baseline covers public, entrypoint and build config",
  [
    "public/*",
    "next.config.ts",
    "docker-compose.yml",
    "Dockerfile",
    "docker-entrypoint.sh",
    ".dockerignore",
    "tsconfig.json",
    "package.json",
  ].every((s) => baseline.includes(s))
);
check(
  "baseline excludes runtime trees",
  [".next", "node_modules", "artifacts", "data", ".deploy-backup", "backups"].every((s) =>
    baseline.includes(s)
  )
);
check(
  "missing nginx baseline or DB check is a FAILURE",
  baseline.includes("FAIL nginx baseline") &&
    baseline.includes("FAIL DB integrity check unavailable")
);
check(
  "baseline verifies nginx and DB integrity",
  baseline.includes("nginx.baseline") && baseline.includes("DB_INTEGRITY")
);

check("prune-activities.mjs exists", prune.length > 500);
check(
  "prune-activities defaults to dry-run",
  prune.includes('process.argv.includes("--apply")') && prune.includes("dry-run")
);
check(
  "prune-activities never writes is_active",
  !prune.includes("is_active =") && !prune.includes("UPDATE activities")
);
check(
  "prune-activities uses full timestamp cutoff",
  prune.includes("getUTCHours()") && prune.includes("end_at < ?")
);
check(
  "prune-activities uses site timezone",
  prune.includes("TZ_OFFSET") && prune.includes("offsetMin")
);
check(
  "prune-activities exports rows before delete",
  prune.includes("activities-prune-") && prune.includes("JSON.stringify")
);
check(
  "prune-activities backs up before apply",
  prune.includes(".bak-activities-") && prune.includes("await reader.backup")
);
check("prune-activities warns to stop web on apply", prune.includes("请先停掉 web"));
check("prune-activities discloses physical delete", prune.includes("Physical DELETE"));

check("auto-prune-activities.mjs exists", autoPrune.length > 1000);
check(
  "auto-prune defaults to dry-run",
  autoPrune.includes('process.argv.includes("--apply")') && autoPrune.includes("dry-run")
);
check(
  "auto-prune targets all expired rows",
  autoPrune.includes("end_at IS NOT NULL") && !autoPrune.includes("is_active = 1 AND end_at")
);
check("auto-prune allows zero-day retention", autoPrune.includes("Math.max(0,"));
check(
  "auto-prune absent retention env falls back to 90",
  autoPrune.includes('envRaw === "" ? NaN') && autoPrune.includes("Math.max(0,")
);
check(
  "auto-prune never writes is_active",
  !autoPrune.includes("UPDATE activities") && !autoPrune.includes("is_active = 0")
);
check(
  "auto-prune uses full timestamp cutoff",
  autoPrune.includes("getUTCHours()") && autoPrune.includes("end_at < ?")
);
check(
  "auto-prune has retention days",
  autoPrune.includes("--retention-days=") && autoPrune.includes("retentionDays")
);
check(
  "auto-prune has kill switch",
  autoPrune.includes("ACTIVITIES_PRUNE_ENABLED") && autoPrune.includes('!== "0"')
);
check(
  "auto-prune exports rows before delete",
  autoPrune.includes("activities-prune-auto-") &&
    autoPrune.includes("writeFileSync") &&
    autoPrune.indexOf("writeFileSync") < autoPrune.indexOf("DELETE FROM activities")
);
check(
  "auto-prune backs up before delete",
  autoPrune.includes(".bak-activities-auto-") &&
    autoPrune.includes("await reader.backup") &&
    autoPrune.indexOf("await reader.backup") < autoPrune.indexOf("DELETE FROM activities")
);
check(
  "auto-prune caps old backups and exports",
  autoPrune.includes("keepBackups") && autoPrune.includes("keepExports")
);
check(
  "prune cron has its own flock",
  pruneCron.includes("flock -n 9") && pruneCron.includes("xianbaoju-activities-prune.lock")
);
check(
  "prune cron maps container DB path",
  pruneCron.includes("/app/data/*") && pruneCron.includes("APP_DIR/data/")
);
check(
  "prune cron reads env without rebuild",
  pruneCron.includes("ACTIVITIES_PRUNE_ENABLED") &&
    pruneCron.includes("ACTIVITIES_PRUNE_RETENTION_DAYS") &&
    pruneCron.includes('sub(/\\r$/, "")') &&
    autoPrune.includes('.trim() !== "0"')
);
check(
  "setup installs activities prune cron",
  setup.includes("/etc/cron.d/xianbaoju-activities") &&
    setup.includes("deploy/activities-prune-cron.sh")
);
check(
  "setup hardens activities prune log",
  setup
    .split("\n")
    .some(
      (line) =>
        line.includes("/var/log/xianbaoju-activities-prune.log") && line.includes("chmod 600")
    )
);

check("INCIDENT-RESPONSE.md exists", sop.length > 800);
check(
  "SOP covers crash / tamper / secret / data",
  ["崩溃", "篡改", "密钥", "数据"].every((s) => sop.includes(s))
);
check(
  "SOP states human actions and rollback point",
  sop.includes("需人动作") && sop.includes("回滚点")
);
check("SOP states ICP-filing restriction", sop.includes("备案") && sop.includes("不接联盟投放"));
check("SOP states same-host backup is not offsite", sop.includes("同机"));
check("SOP discloses known gaps", sop.includes("本轮已知缺口"));
check(
  "setup-server template installs self-heal cron",
  setup.includes("self-heal.sh") && setup.includes("ALLOW_REBOOT=1")
);
check(
  "setup-server template installs integrity cron",
  setup.includes("integrity-baseline.sh check")
);
check(
  "emergency workflow runs the guard",
  wf.includes("check-emergency.mjs") && wf.includes("--self-test")
);
check(
  "bundle push defaults to dry-run",
  bundlePush.includes('process.argv.includes("--upload")') && bundlePush.includes("dryRun")
);
check(
  "openapi doc records endpoint/frequency/cursor",
  openapiDoc.includes("openapi/post") &&
    openapiDoc.includes("每分钟") &&
    openapiDoc.includes("openapi_cursor")
);

const failed = checks.filter((c) => !c.ok);
for (const c of checks)
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok ? "" : " -- " + c.why}`);
console.log(`应急护栏：${checks.length - failed.length}/${checks.length} 通过`);
process.exit(failed.length ? 1 : 0);
