import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check-deploy-preflight.mjs");
const baseFile = path.join(here, "..", "deploy", "scheduled-deploy.sh");
const base = fs.readFileSync(baseFile, "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deploypreflight-"));
let pass = 0;
let total = 0;

function check(label, ok, out = "") {
  total++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (ok) pass++;
  else if (out) console.log(String(out).trim());
}

function run(file) {
  const r = spawnSync(process.execPath, [checker, "--file", file, "--json"], {
    encoding: "utf8",
  });
  let verdict = null;
  try {
    verdict = JSON.parse(r.stdout || "{}");
  } catch {
    verdict = null;
  }
  return { status: r.status, verdict, out: `${r.stdout || ""}${r.stderr || ""}` };
}

function mutant(label, next) {
  check(`${label}：夹具已变异`, next !== base);
  const dir = fs.mkdtempSync(path.join(tmp, "case-"));
  try {
    const file = path.join(dir, "scheduled-deploy.sh");
    fs.writeFileSync(file, next);
    const r = run(file);
    check(label, r.status === 1 && r.verdict?.ok === false && Number(r.verdict?.failed) > 0, r.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  const r = run(baseFile);
  check("基线脚本通过正检", r.status === 0 && r.verdict?.ok === true, r.out);
}

mutant(
  "默认阈值回退到 3GB 被抓",
  base.replace('MIN_FREE_GB="${MIN_FREE_GB:-12}"', 'MIN_FREE_GB="${MIN_FREE_GB:-3}"')
);

mutant(
  "最终闸门写死 3GB 被抓",
  base.replace('[ "${free_gb:-0}" -ge "$MIN_FREE_GB" ]', '[ "${free_gb:-0}" -ge 3 ]')
);

mutant("image prune 带 -a 被抓", base.replace("docker image prune -f", "docker image prune -af"));

mutant(
  "删掉 builder prune 被抓",
  base.replace(
    '  docker builder prune -af >>"$LOG" 2>&1 || { log "FAIL docker builder prune"; exit 2; }',
    "  : # builder prune removed"
  )
);

mutant(
  "清理命令放到 build 之后被抓",
  base.replace(
    "  docker builder prune -af",
    '  (cd "$APP_DIR" && docker compose --env-file .env.local build web web-g backup) >>"$LOG" 2>&1 || true\n  docker builder prune -af'
  )
);

mutant(
  "清理命令放到 trusted compose build 之后被抓",
  base.replace(
    "  docker builder prune -af",
    '  (cd "$APP_DIR" && docker compose "${COMPOSE_ARGS[@]}" build web web-g backup) >>"$LOG" 2>&1 || true\n  docker builder prune -af'
  )
);

mutant(
  "GB 折算改为向上取整被抓",
  base.replace(
    "free_gb=$(( ${free_mb:-0} / 1024 ))",
    "free_gb=$(( (${free_mb:-0} + 1023) / 1024 ))"
  )
);

{
  const needle = `free_mb=\$(df -BM / | awk 'NR == 2 { gsub("M", "", \$4); print \$4 }')`;
  const first = base.indexOf(needle);
  const second = base.indexOf(needle, first + 1);
  let next = base;
  if (second >= 0) {
    next = `${base.slice(0, second)}: # recheck removed${base.slice(second + needle.length)}`;
  }
  mutant("删掉清理后复测被抓", next);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
