import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-prod-config.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prodcfgneg-"));
let pass = 0;
let total = 0;

// 必须用内置 fixture：deploy/.env.production 被 .gitignore 排除，干净 CI checkout 上不存在。
// 若从真实仓库读基线，负测会比 checker 本身更严（checker 的 expectOff(..., false) 容忍缺失），
// 导致 CI 上 6 个用例全红。变异只发生在 os.tmpdir() 的影子目录，不碰真实文件。
const FIXTURE = {
  ".env.example": "CSP_TRUSTED_TYPES=off\n",
  "deploy/.env.production":
    "CSP_TRUSTED_TYPES=off\nAPT_MIRROR=mirrors.example.com\nNPM_REGISTRY=https://registry.example.com\n",
  "deploy/generate-secrets.mjs":
    'const rows = ["CSP_TRUSTED_TYPES=off", "APT_MIRROR=", "NPM_REGISTRY="];\n',
  "deploy/nginx-limits.conf": "limit_req_zone $binary_remote_addr zone=xbj_page:10m rate=30r/s;\n",
  "deploy/nginx.conf":
    "http {\n    location / {\n        limit_req zone=xbj_page burst=20 nodelay;\n    }\n}\n",
};
const FILES = Object.keys(FIXTURE);
const load = () => structuredClone(FIXTURE);

function mutateOrThrow(text, from, to, label) {
  const next = text.replace(from, to);
  if (next === text) throw new Error(`变异未生效：${label}`);
  return next;
}

function runCase(label, mutate, wantExit, hint) {
  total++;
  const d = path.join(tmp, `case-${total}`);
  for (const f of FILES) fs.mkdirSync(path.join(d, path.dirname(f)), { recursive: true });
  try {
    const files = load();
    mutate(files);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text, "utf8");
  } catch (err) {
    console.log(`FAIL ${label} (${err.message})`);
    return;
  }
  const r = spawnSync(process.execPath, [script], { cwd: d, encoding: "utf8" });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const hit = r.status === wantExit && (!hint || out.includes(hint));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${r.status}, hint=${hint ?? "-"})`);
  if (hit) pass++;
  else if (!hint || !out.includes(hint)) console.log(out.slice(-300));
}

runCase("基线未改动全 PASS", () => {}, 0, "结果：PASS");
runCase(
  ".env.example 改 on 被抓",
  (c) => {
    c[".env.example"] = mutateOrThrow(
      c[".env.example"],
      "CSP_TRUSTED_TYPES=off",
      "CSP_TRUSTED_TYPES=on",
      "env off->on"
    );
  },
  1,
  "必须为 off"
);
runCase(
  "生成器缺 CSP_TRUSTED_TYPES=off 被抓",
  (c) => {
    c["deploy/generate-secrets.mjs"] = mutateOrThrow(
      c["deploy/generate-secrets.mjs"],
      '"CSP_TRUSTED_TYPES=off"',
      '"CSP_TRUSTED_TYPES=on"',
      "generator off->on"
    );
  },
  1,
  "必须写 CSP_TRUSTED_TYPES=off"
);
runCase(
  "nginx zone 丢失被抓",
  (c) => {
    c["deploy/nginx-limits.conf"] = mutateOrThrow(
      c["deploy/nginx-limits.conf"],
      "zone=xbj_page",
      "zone=xbj_other",
      "zone"
    );
  },
  1,
  "xbj_page"
);
runCase(
  "location / 丢 limit_req 被抓",
  (c) => {
    c["deploy/nginx.conf"] = mutateOrThrow(
      c["deploy/nginx.conf"],
      /limit_req\s+zone=xbj_page[^\n]*/,
      "",
      "limit_req in location /"
    );
  },
  1,
  "location / 没有使用 xbj_page"
);
runCase(
  ".env.production 缺 APT_MIRROR 被抓",
  (c) => {
    c["deploy/.env.production"] = mutateOrThrow(
      c["deploy/.env.production"],
      /^APT_MIRROR=.*$/m,
      "",
      "APT_MIRROR"
    );
  },
  1,
  "缺少 APT_MIRROR"
);
runCase(
  "根目录 .env.local.bak-<ts> 被抓且给出 .deploy-backup/env-backups/ 修复指引（#64）",
  (c) => {
    c[".env.local.bak-20270101T000000Z"] = "CSP_TRUSTED_TYPES=off\nADMIN_SECRET=leak\n";
  },
  1,
  "mkdir -p .deploy-backup/env-backups && mv .env.local.bak-20270101T000000Z .deploy-backup/env-backups/"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
