#!/usr/bin/env node
/**
 * 全自动 CD 静态门禁（2026-12-04）。
 *
 * 只读校验 .github/workflows/cd.yml、deploy/scheduled-deploy.sh 与 deploy/cd-sudoers.conf，不执行任何部署动作、不读 .env*。
 * 检查面：触发器 / 同 SHA 双绿门禁 / concurrency / 打包排除 / Secrets 与明文禁令 /
 *         部署与验收脚本 / 精确回滚顺序与兜底 / 证据回传与 artifact 上传 / uses 白名单。纯文本正则判定，不引入第三方依赖。
 *
 * 用法：
 *   node scripts/check-cd.mjs
 *   node scripts/check-cd.mjs --json
 *   node scripts/check-cd.mjs --out artifacts/cd-check.json
 *   node scripts/check-cd.mjs --self-test          # 内存 _BAD_ 反例，不写临时文件
 *   node scripts/check-cd.mjs --window <last> <sha> # 普通 Node+git：判定锚点..目标 SHA 窗口（最后一行 decision=...）
 *
 * 退出码：0 = PASS；1 = 断言失败或自测漏检；2 = cd.yml 缺失/不可读，或 --window 判定 reject。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CD_PATH = join(ROOT, ".github", "workflows", "cd.yml");
const DEPLOY_PATH = join(ROOT, "deploy", "scheduled-deploy.sh");
const VERIFY_SUDOERS_NEEDLE =
  "sudo -n /usr/bin/env DOMAIN=xianbaoju.com /usr/bin/bash /srv/xianbaoju/deploy/verify-deployment.sh";
const QUEUE_CANONICAL_NEEDLE =
  "grep -Eq '^/tmp/xbj-deploy/queue/xianbaoju-[0-9a-f]{40}\\.tar\\.gz$'";
const ARCHIVE_EXCLUDE_DEPLOY_NEEDLE = "':(exclude)deploy/'";
const ARCHIVE_EXCLUDE_COMPOSE_NEEDLE = "':(exclude)docker-compose.yml'";
const ARCHIVE_EXCLUDE_DOCKERFILE_NEEDLE = "':(exclude)Dockerfile'";
const PACKAGE_PATH_GUARD_NEEDLE =
  "'(^|/)(deploy|data|artifacts|\\.deploy-backup|\\.git)(/|$)|(^|/)\\.env|(^|/)\\.\\.(/|$)|^/|(^|/)docker-compose\\.yml$|(^|/)Dockerfile$'";
const PACKAGE_LINK_GUARD_NEEDLE = "grep -Eq '^[lh]'";
const HMAC_ENV_NEEDLE = "DEPLOY_PACKAGE_HMAC: ${{ secrets.DEPLOY_PACKAGE_HMAC }}";
const HMAC_RUNNER_NEEDLE = 'openssl dgst -sha256 -hmac "$DEPLOY_PACKAGE_HMAC" -hex';
const HMAC_MANIFEST_NEEDLE = "hmac_sha256=$pkg_hmac";
const HMAC_SECRET_NEEDLE = "HMAC_SECRET_FILE=/etc/xianbaoju/cd-package.hmac";
const HMAC_OWNER_NEEDLE = "hmac_owner=$(stat -c '%U:%G' \"$HMAC_SECRET_FILE\")";
const HMAC_MODE_NEEDLE = "hmac_mode=$(stat -c '%a' \"$HMAC_SECRET_FILE\")";
const HMAC_VERIFY_NEEDLE = 'openssl dgst -sha256 -hmac "$hmac_secret" -hex';
const TRUSTED_COMPOSE_NEEDLE = "TRUSTED_COMPOSE=/etc/xianbaoju/docker-compose.yml";
const COMPOSE_ARGS_NEEDLE =
  'COMPOSE_ARGS=(-f "$TRUSTED_COMPOSE" --project-directory "$APP_DIR" --env-file "$APP_DIR/.env.local")';
const KEEP_DIR_SYMLINK_NEEDLE = "--keep-directory-symlink";
// #57：home 探针有界重试（nginx reload 瞬态空响应），失败判定与回滚语义不变。
const HOME_LOOP_NEEDLE = "for attempt in 1 2 3; do";
const HOME_CURL_NEEDLE =
  "home=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)";
const HOME_RETRY_LOG_NEEDLE = 'log "HOME_RETRY attempt=$attempt code=$home"';
const HOME_FAIL_NEEDLE = '[ "$home" = "200" ] || fail "home=$home"';
// #59：CSP GET 探针 3 次有界重试（单次 HEAD 5s 超时误报 CSP header missing 触发误回滚）。
const CSP_LOOP_NEEDLE = "for csp_attempt in 1 2 3; do";
const CSP_CURL_NEEDLE =
  "csp_out=$(curl -sS -D - -o /dev/null --connect-timeout 3 --max-time 15 -w '\\nCSP_HTTP=%{http_code}' http://127.0.0.1/ 2>/dev/null || true)";
const CSP_RETRY_LOG_NEEDLE = 'log "CSP_RETRY attempt=$csp_attempt code=${csp_code:-none}"';
const CSP_OK_NEEDLE = 'if [ "$csp_code" = "200" ] && [ -n "$csp_value" ]; then';
const CSP_FAIL_NEEDLE = '[ "$csp_ok" -eq 1 ] || fail "CSP header missing"';
const PIPESTATUS_NEEDLE = "deploy_rc=${PIPESTATUS[0]}";
const CONSOLE_FAIL_NEEDLE = "console_last_fail=";
// #58：DISK_LOW 备份目录预算兜底（白名单 / 权限 / 不删 .db.gz），硬门禁保持 12GB。
const DISK_LOW_NEEDLE = 'log "DISK_LOW conservative prune before build"';
const BACKUP_COMPACT_FN_NEEDLE = "compact_backup_dbs() {";
const BACKUP_DIR_NEEDLE = 'local backup_dir="$APP_DIR/backups"';
const BACKUP_DB_WHITELIST_NEEDLE = "-name 'zhxb-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*.db'";
const BACKUP_USER_DELETE_GUARD_NEEDLE = "! -name 'zhxb-user-delete-*'";
const BACKUP_GZ_TMP_GUARD_NEEDLE = "! -name '*.gz.tmp'";
const BACKUP_GZ_EXISTS_NEEDLE = '[ -e "$f.gz" ] || [ -L "$f.gz" ]';
const BACKUP_CHMOD_NEEDLE = 'chmod 600 -- "$tmp"';
const BACKUP_CHOWN_NEEDLE = 'chown 999:999 -- "$tmp"';
const BACKUP_COMPACT_CALL_NEEDLE = "\n  compact_backup_dbs\n";
const MIN_FREE_NEEDLE = 'MIN_FREE_GB="${MIN_FREE_GB:-12}"';
const DISK_HARD_GATE_NEEDLE =
  "FAIL disk free ${free_gb}GB < ${MIN_FREE_GB}GB after conservative prune";
const FAIL_FN_NEEDLE = 'fail() { log "FAIL $1"; rollback; exit 2; }';
const ROLLBACK_TAG_NEEDLE = "docker tag ciying-xianbao:rollback ciying-xianbao:latest || true";
// #63 (2026-12-31)：cron 锚点守卫与回滚隔离——queue 滞留旧包不得造成降级部署。
const STALE_DIR_NEEDLE = 'STALE_DIR="$STATE_DIR/stale-packages"';
const STALE_MV_NEEDLE = 'mv "$PKG" "$STALE_DIR/"';
const ANCHOR_SHA_PARSE_NEEDLE =
  "ANCHOR_SHA=$(sed -n 's/^HEAD=//p' \"$APP_DIR/.deploy-anchor\" 2>/dev/null | awk '{print $1}' || true)";
const ANCHOR_AT_PARSE_NEEDLE =
  "ANCHOR_AT=$(sed -n 's/^HEAD=.* DEPLOYED_AT_UTC=\\([^ ]\\{1,\\}\\).*/\\1/p' \"$APP_DIR/.deploy-anchor\" 2>/dev/null | head -n 1 || true)";
const ANCHOR_EQ_NEEDLE = '[ "$name_sha" = "$ANCHOR_SHA" ]';
const ANCHOR_MTIME_NEEDLE = 'stat -c %Y "$PKG"';
const ANCHOR_LT_NEEDLE = '-lt "$anchor_epoch"';
const STALE_SKIP_LOG_NEEDLE = "SKIP stale package sha=";
const ROLLBACK_QUARANTINE_NEEDLE = "ROLLBACK quarantine package";
const SUDOERS_PATH = join(ROOT, "deploy", "cd-sudoers.conf");
const HEX40_PATTERN = "[0-9a-f]".repeat(40);
const SUDOERS_EVIDENCE_NEEDLE = `/tmp/xbj-deploy/evidence-${HEX40_PATTERN}`;
const SUDOERS_EVIDENCE_FILE_NEEDLES = [
  `/tmp/xbj-deploy/evidence-${HEX40_PATTERN}/scheduled-deploy.log`,
  `/tmp/xbj-deploy/evidence-${HEX40_PATTERN}/scheduled-deploy.last`,
  `/tmp/xbj-deploy/evidence-${HEX40_PATTERN}/deploy-anchor`,
  `/tmp/xbj-deploy/evidence-${HEX40_PATTERN}/xianbaoju-${HEX40_PATTERN}.manifest`,
];
const SUDOERS_QUEUE_NEEDLE = `/tmp/xbj-deploy/queue/xianbaoju-${HEX40_PATTERN}.tar.gz`;
const SUDOERS_MANIFEST_NEEDLE = `/tmp/xbj-deploy/done/xianbaoju-${HEX40_PATTERN}.manifest`;
const SUDOERS_ANCHOR_NEEDLE = `/srv/xianbaoju/deploy/anchor-sync.sh ${HEX40_PATTERN}`;
const SUDOERS_VERIFY_NEEDLE =
  "/usr/bin/env DOMAIN=xianbaoju.com /usr/bin/bash /srv/xianbaoju/deploy/verify-deployment.sh";
const argv = process.argv.slice(2);
const selfTest = argv.includes("--self-test");
const asJson = argv.includes("--json");
const outEq = argv.find((a) => a.startsWith("--out="));
const outIdx = argv.indexOf("--out");
const outArg = outEq ? outEq.slice("--out=".length) : outIdx >= 0 ? argv[outIdx + 1] : "";
const outPath = outArg && !outArg.startsWith("--") ? resolve(ROOT, outArg) : null;

/** 去 YAML/-shell 注释，避免文档或注释里的关键字造成假绿；保留引号内内容。 */
function stripComments(src) {
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === quote && src[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i += 1;
      if (i < src.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

// #52：CD 部署窗口判定（上次成功部署锚点 -> 本次目标 SHA）。
// 文档口径与旧 cd.yml grep '^(docs/|[^/]+\.md$)' 逐字一致：docs/ 下任意路径或顶层 *.md。
const HEX40_RE = /^[0-9a-f]{40}$/;
const DOC_FILE_RE = /^(?:docs\/|[^/]+\.md$)/;
const WINDOW_REASON_TEXT = {
  invalid_sha: "锚点或目标 SHA 不是 40 位小写十六进制",
  "already-deployed": "上次部署锚点已等于目标 SHA，视为已部署",
  "superseded-anchor": "目标提交已被部署锚点包含（旧 SHA 重跑），跳过部署",
  anchor_not_ancestor: "上次部署锚点不是目标 SHA 的祖先（疑似回退/分叉）",
  git_error: "git 查询窗口失败（fail-closed）",
  "empty-window": "锚点..目标 SHA 区间无文件改动（空提交/空区间）",
  "docs-only": "区间内全部为文档文件，跳过部署",
  "runtime-changes": "区间内存在非文档（运行时）文件，必须部署",
};

/** 纯函数：按文档口径把窗口内文件分为文档与非文档（去空行、去重、排序）。 */
function classifyWindowFiles(files) {
  const all = [
    ...new Set(
      (Array.isArray(files) ? files : [])
        .map((f) => String(f).trim().replace(/\\/g, "/"))
        .filter(Boolean)
    ),
  ].sort();
  const docs = all.filter((f) => DOC_FILE_RE.test(f));
  const runtime = all.filter((f) => !DOC_FILE_RE.test(f));
  return { all, docs, runtime };
}

/** 纯函数：窗口判定唯一真值源；自测与 --window 实跑共用，避免两套口径。 */
function windowVerdict({
  last,
  sha,
  isAncestor,
  shaIsAncestorOfLast,
  commitFiles = null,
  files = null,
} = {}) {
  const allFiles = Array.isArray(files) ? files : (commitFiles || []).flat();
  const classified = classifyWindowFiles(allFiles);
  const base = { ...classified, rejectKind: "", reason: "" };
  if (!HEX40_RE.test(String(last || "")) || !HEX40_RE.test(String(sha || ""))) {
    return { ...base, decision: "reject", rejectKind: "invalid_sha", reason: "invalid_sha" };
  }
  if (last === sha) {
    return { ...base, decision: "skip", reason: "already-deployed" };
  }
  // #63 (2026-12-31)：目标 SHA 已被部署锚点包含 = 旧 SHA 重跑，跳过而非 reject。
  if (shaIsAncestorOfLast === true && last !== sha) {
    return { ...base, decision: "skip", reason: "superseded-anchor" };
  }
  if (!isAncestor) {
    return {
      ...base,
      decision: "reject",
      rejectKind: "anchor_not_ancestor",
      reason: "anchor_not_ancestor",
    };
  }
  if (classified.all.length === 0) {
    return { ...base, decision: "skip", reason: "empty-window" };
  }
  if (classified.runtime.length === 0) {
    return { ...base, decision: "skip", reason: "docs-only" };
  }
  return { ...base, decision: "deploy", reason: "runtime-changes" };
}

function gitRead(args, cwd) {
  const r = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: typeof r.status === "number" ? r.status : 1,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error || null,
  };
}

function splitLines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** --window <last> <sha>：输出窗口日志，最后一行固定 decision=skip|deploy|reject。 */
function runWindowMode(lastArg, shaArg, cwd = process.cwd()) {
  const log = (line) => console.log(line);
  const last = String(lastArg || "");
  const sha = String(shaArg || "");
  const reject = (kind, lines = []) => {
    for (const line of lines) log(line);
    log(`window_reject=${kind}`);
    log(`decision_reason=${kind} ${WINDOW_REASON_TEXT[kind] || ""}`.trim());
    log("decision=reject");
    return 2;
  };
  if (!HEX40_RE.test(last) || !HEX40_RE.test(sha)) {
    return reject("invalid_sha", [
      `last_anchor=${last || "missing"}`,
      `target_sha=${sha || "missing"}`,
    ]);
  }
  log(`last_anchor=${last}`);
  log(`target_sha=${sha}`);
  if (last === sha) {
    const v = windowVerdict({ last, sha, isAncestor: true, files: [] });
    log("window_commits=0");
    log(`decision_reason=${v.reason} ${WINDOW_REASON_TEXT[v.reason]}`);
    log("decision=skip");
    return 0;
  }
  // #63 (2026-12-31)：反向探测——目标 SHA 是锚点祖先 = 旧 SHA 重跑已被后代覆盖，
  // decision=skip（不再是 reject）；探测出错（rc!=0 且 rc!=1）仍 fail-closed。
  const rev = gitRead(["merge-base", "--is-ancestor", sha, last], cwd);
  if (rev.status === 0) {
    log("window_commits=0");
    log(`decision_reason=superseded-anchor ${WINDOW_REASON_TEXT["superseded-anchor"]}`);
    log("decision=skip");
    return 0;
  }
  if (rev.status !== 1) {
    return reject("git_error", [`git_stderr=${rev.stderr.trim() || "reverse merge-base failed"}`]);
  }
  const anc = gitRead(["merge-base", "--is-ancestor", last, sha], cwd);
  if (anc.status === 1) {
    return reject("anchor_not_ancestor", ["window_probe=merge-base rc=1"]);
  }
  if (anc.status !== 0) {
    return reject("git_error", [`git_stderr=${anc.stderr.trim() || "merge-base failed"}`]);
  }
  const logRes = gitRead(["log", "--first-parent", "--format=%H %s", `${last}..${sha}`], cwd);
  if (logRes.status !== 0) {
    return reject("git_error", [`git_stderr=${logRes.stderr.trim() || "git log failed"}`]);
  }
  const commits = splitLines(logRes.stdout);
  log(`window_commits=${commits.length}`);
  for (const commit of commits) log(`window_commit=${commit}`);
  const filesRes = gitRead(
    ["log", "--first-parent", "--format=", "--name-only", `${last}..${sha}`],
    cwd
  );
  if (filesRes.status !== 0) {
    return reject("git_error", [
      `git_stderr=${filesRes.stderr.trim() || "git log --name-only failed"}`,
    ]);
  }
  const files = splitLines(filesRes.stdout);
  const v = windowVerdict({ last, sha, isAncestor: true, files });
  log(`window_files=${v.all.length}`);
  log(`window_runtime_files=${v.runtime.length}`);
  for (const file of v.runtime) log(`window_runtime_file=${file}`);
  for (const file of v.docs) log(`window_doc_file=${file}`);
  log(`decision_reason=${v.reason} ${WINDOW_REASON_TEXT[v.reason]}`);
  log(`decision=${v.decision}`);
  return 0;
}

function indentOf(line) {
  const m = /^\s*/.exec(line);
  return m ? m[0].length : 0;
}

/** 取某个顶层/嵌套键的缩进块，用于把 workflow_run / concurrency 的断言限制在块内。 */
function getBlock(lines, headerRe) {
  const idx = lines.findIndex((line) => headerRe.test(line));
  if (idx < 0) return { header: -1, text: "" };
  const base = indentOf(lines[idx]);
  const buf = [lines[idx]];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      buf.push(line);
      continue;
    }
    if (indentOf(line) <= base) break;
    buf.push(line);
  }
  return { header: idx, text: buf.join("\n") };
}

function mappingValue(block, key) {
  const lines = block.split(/\r?\n/);
  const re = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`);
  const idx = lines.findIndex((line) => re.test(line));
  if (idx < 0) return "";
  const m = re.exec(lines[idx]);
  const base = indentOf(lines[idx]);
  let value = m[1] || "";
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (indentOf(line) <= base) break;
    value += `\n${line.trim()}`;
  }
  return value;
}

function windows(lines, predicate, radius = 6) {
  const result = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (predicate(lines[i])) {
      result.push(lines.slice(Math.max(0, i - radius), i + radius + 1).join("\n"));
    }
  }
  return result;
}

const API_BASE_RE = /actions\/workflows/i;
const API_LIB_RE = /listWorkflowRunsForRepo|getWorkflowRun|github\.rest\.actions|octokit/i;
// 兼容两种写法：API 路径内联在 gh api 行，或先定义 API base 再在 gh api 行拼 $API/$wf/runs。
const RUNS_CALL_RE = /gh\s+api[^\n]*(?:\/runs|listWorkflowRunsForRepo|getWorkflowRun)/i;

/** 纯函数：输入 cd.yml 文本，输出逐项证据；自测与实检共用同一判定器。 */
function runChecks(raw) {
  const text = stripComments(raw);
  const lines = text.split(/\r?\n/);
  const rows = [];
  const check = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });

  const wr = getBlock(lines, /^\s*workflow_run\s*:\s*$/);
  check(
    "trigger-workflow-run",
    wr.header >= 0,
    wr.header >= 0 ? "存在 workflow_run 触发器" : "缺少 workflow_run 触发器"
  );
  const wfValue = mappingValue(wr.text, "workflows");
  check(
    "trigger-ci-workflow",
    /\bCI\b|ci\.yml/i.test(wfValue),
    `workflow_run 限定工作流=${wfValue.replace(/\s+/g, " ").trim() || "缺失"}`
  );
  check(
    "trigger-ci-success",
    /conclusion\s*={2,3}\s*['"]?success/i.test(text),
    "需显式断言 workflow_run.conclusion == 'success'"
  );
  check(
    "trigger-workflow-dispatch",
    /^\s*workflow_dispatch\s*:/m.test(text),
    "需保留 workflow_dispatch 手动触发"
  );

  const apiIdx = lines.flatMap((line, i) =>
    RUNS_CALL_RE.test(line) || API_LIB_RE.test(line) ? [i] : []
  );
  check(
    "gate-api-trace",
    apiIdx.length > 0 && (API_BASE_RE.test(text) || API_LIB_RE.test(text)),
    `检测到 ${apiIdx.length} 处 CI/Docker runs API 查询痕迹`
  );
  check(
    "gate-same-sha",
    apiIdx.some((i) => /head_sha/i.test(lines[i])),
    "API 查询必须按 head_sha 过滤，确保同一 SHA"
  );
  const gateWindows = windows(lines, (line) => RUNS_CALL_RE.test(line) || API_LIB_RE.test(line), 8);
  check(
    "gate-ci-docker-green",
    gateWindows.some(
      (w) =>
        /conclusion/i.test(w) &&
        /\bci(?:\.yml)?\b/i.test(w) &&
        /\bdocker(?:\.yml)?\b/i.test(w) &&
        /success/i.test(w)
    ),
    "需在同 SHA 上同时校验 CI 与 Docker 的 conclusion=success"
  );

  // #52：纯文档/空提交判定窗口必须是「上次部署锚点 -> 目标 SHA」，不能退回 ${SHA}^ 只看最新提交。
  const docsStep = getBlock(lines, /^\s*-\s*name:\s*纯文档\s*\/\s*空提交判定/);
  const docsText = docsStep.text;
  const docsLines = docsText.split(/\r?\n/);
  const docsSecretNames = ["DEPLOY_SSH_KEY", "DEPLOY_HOST", "DEPLOY_USER", "DEPLOY_KNOWN_HOSTS"];
  const missingDocsSecrets = docsSecretNames.filter(
    (name) => !new RegExp(`secrets\\.${name}\\b`).test(docsText)
  );
  const anchorReadLine = docsLines.find(
    (line) =>
      /\bssh\b/.test(line) && line.includes("/srv/xianbaoju/.deploy-anchor") && /\bcat\b/.test(line)
  );
  const anchorValidateRe = /grep -Eq '\^\[0-9a-f\]\{40\}\$'[\s\S]{0,200}?exit\s+1/;
  const anchorOk =
    docsStep.header >= 0 &&
    Boolean(anchorReadLine) &&
    docsText.includes("HEAD=\\([0-9a-f]\\{40\\}") &&
    /chmod 600 "\$key"/.test(docsText) &&
    missingDocsSecrets.length === 0 &&
    anchorValidateRe.test(docsText);
  check(
    "cd-window-last-anchor",
    anchorOk,
    anchorOk
      ? "docs step 用同款临时 key 0600 SSH 只读 .deploy-anchor 解析 HEAD=<40hex>，缺失/非法 exit 1"
      : `docs 窗口锚点不合规（step=${docsStep.header >= 0} 缺失secrets=${missingDocsSecrets.join(",") || "无"} ssh读锚点=${Boolean(anchorReadLine)}）`
  );
  const caseArm = (armRe) => {
    const idx = docsLines.findIndex((line) => armRe.test(line));
    if (idx < 0) return null;
    const arm = [docsLines[idx]];
    for (let i = idx + 1; i < docsLines.length; i += 1) {
      arm.push(docsLines[i]);
      if (/^\s*;;\s*$/.test(docsLines[i])) break;
    }
    return arm;
  };
  const skipArm = caseArm(/^\s*decision=skip\)\s*$/);
  const deployArm = caseArm(/^\s*decision=deploy\)\s*$/);
  const rejectArm = caseArm(/^\s*decision=reject\)\s*$/);
  const defaultArm = caseArm(/^\s*\*\)\s*$/);
  const armHasExit = (arm) => Boolean(arm && arm.some((line) => /\bexit\s+1\b/.test(line)));
  const skipWriteRe = /echo\s+["']skip=true["']\s*>>\s*["']?\$\{?GITHUB_OUTPUT\}?["']?/;
  const skipWriteLines = docsLines.filter((line) => skipWriteRe.test(line));
  const skipWriteInArm = Boolean(skipArm && skipArm.some((line) => skipWriteRe.test(line)));
  const callsWindow = /node\s+scripts\/check-cd\.mjs\s+--window\s+"\$LAST"\s+"\$SHA"/.test(
    docsText
  );
  const decisionFromTail = /decision=\$\([^\n]*decision_out[^\n]*tail\s+-n\s+1\s*\)/.test(docsText);
  const usesParentWindow =
    /git\s+rev-parse[^\n]*\^/.test(docsText) || /diff[^\n]*--name-only/.test(docsText);
  const decisionOk =
    docsStep.header >= 0 &&
    callsWindow &&
    decisionFromTail &&
    !usesParentWindow &&
    skipWriteLines.length === 1 &&
    skipWriteInArm &&
    Boolean(skipArm) &&
    Boolean(deployArm) &&
    armHasExit(rejectArm) &&
    armHasExit(defaultArm);
  check(
    "cd-window-decision",
    decisionOk,
    decisionOk
      ? "docs step 调 check-cd.mjs --window LAST SHA，仅 decision=skip 写 skip=true，deploy 继续、reject/未知 exit 1"
      : `docs 窗口判定接线不合规（step=${docsStep.header >= 0} --window=${callsWindow} 读末行=${decisionFromTail} 旧父提交窗口=${usesParentWindow} skip写入=${skipWriteLines.length} 在skip分支=${skipWriteInArm} reject失败=${armHasExit(rejectArm)} 未知失败=${armHasExit(defaultArm)}）`
  );

  const concurrency = getBlock(lines, /^\s*concurrency\s*:/);
  check(
    "concurrency",
    concurrency.header >= 0 && /\bgroup\s*:/.test(concurrency.text),
    "需顶层 concurrency.group 防止并发部署"
  );

  check(
    "archive-autocrlf",
    /core\.autocrlf=false["']?\s+archive/i.test(text),
    "打包需使用 core.autocrlf=false archive"
  );
  const hasExclude = (pattern) =>
    new RegExp(`(?::\\(exclude\\)|--exclude[= ]+)[^\\n]{0,40}${pattern}`, "i").test(text);
  check("exclude-env", hasExclude("\\.env(?:\\*|\\.\\*)?"), "打包需排除 .env*");
  check("exclude-data", hasExclude("data\\/?"), "打包需排除 data/");
  check("exclude-artifacts", hasExclude("artifacts\\/?"), "打包需排除 artifacts/");
  check("exclude-git", hasExclude("\\.git(?![\\w-])"), "打包需排除 .git");

  const needSecrets = ["DEPLOY_SSH_KEY", "DEPLOY_HOST", "DEPLOY_USER"];
  const missingSecrets = needSecrets.filter(
    (name) => !new RegExp(`secrets\\.${name}\\b`).test(text)
  );
  check(
    "secrets-deploy",
    missingSecrets.length === 0,
    missingSecrets.length
      ? `缺少 Secrets：${missingSecrets.join(", ")}`
      : "三项部署 Secrets 均来自 secrets 上下文"
  );

  const hasPem = /-----BEGIN (?:RSA |OPENSSH |DSA |EC )?PRIVATE KEY-----/i.test(text);
  const hasSshKey = /\bssh-(?:rsa|ed25519)\s+AAAA[A-Za-z0-9+/=]{40,}/i.test(text);
  check(
    "no-hardcoded-key",
    !hasPem && !hasSshKey,
    hasPem || hasSshKey ? "疑似硬编码私钥" : "未发现硬编码私钥"
  );
  const ips = [...text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)].map((m) => m[0]);
  const deployIps = ips.filter((ip) => ip !== "127.0.0.1"); // 回环探活不是部署目标主机
  check(
    "no-hardcoded-ip",
    deployIps.length === 0,
    deployIps.length
      ? `明文主机/IP：${deployIps.join(", ")}`
      : "无部署机明文 IP（回环 127.0.0.1 除外）"
  );
  const hasPwd =
    /^\s*password\s*[:=]\s*(?!\$\{\{)[^\n]+/im.test(text) ||
    /\bsshpass\s+-p\s+(?!\$\{)['"]?[^\s'"']+/i.test(text);
  check("no-hardcoded-password", !hasPwd, hasPwd ? "疑似硬编码口令" : "未发现硬编码口令");

  check("call-scheduled-deploy", /scheduled-deploy\.sh/.test(text), "需调用 scheduled-deploy.sh");
  check(
    "call-verify-deployment",
    /verify-deployment\.sh/.test(text),
    "需调用 verify-deployment.sh"
  );
  // 不靠「同窗口出现 set -e」或诱饵 echo 的宽松推断：每条真实验收调用都必须显式传播失败。
  const verifyInvokeLines = lines.filter(
    (line) =>
      !/^\s*#/.test(line) && !/\becho\b/i.test(line) && /\bverify-deployment\.sh\b/.test(line)
  );
  check(
    "verify-failure-fails",
    verifyInvokeLines.length > 0 &&
      verifyInvokeLines.every((line) => /\|\|\s*exit\s+[12]/i.test(line)),
    "每条 verify-deployment.sh 调用都必须带 || exit 1（echo 文案不算）"
  );
  check(
    "verify-sudoers-path",
    verifyInvokeLines.length > 0 &&
      verifyInvokeLines.every((line) => line.includes(VERIFY_SUDOERS_NEEDLE)),
    "verify-deployment.sh 必须按 sudoers 白名单用 sudo -n /usr/bin/env DOMAIN=... /usr/bin/bash 绝对路径调用（echo 文案不算）"
  );
  const deadlineSeconds = Number(
    text.match(/deadline=\$\(\(\s*\$\(date \+%s\)\s*\+\s*(\d+)\s*\)\)/)?.[1] || 0
  );
  check(
    "double-green-wait-budget",
    deadlineSeconds >= 2100,
    `双绿等待窗口须 ≥2100s（35min）覆盖上游 30min workflow，当前=${deadlineSeconds}s`
  );
  const retryUses = text.match(/\bremote_retry\s+(?:ssh|scp)\b/g) || [];
  check(
    "evidence-remote-retry",
    /remote_retry\(\)\s*\{/.test(text) && retryUses.length >= 4,
    `证据回传/锚点同步需对瞬时 SSH reset 重试（当前 ${retryUses.length} 处调用）`
  );

  const uses = [...text.matchAll(/^\s*(?:-\s*)?uses\s*:\s*(\S+)/gim)].map((m) =>
    m[1].replace(/^["']|["']$/g, "")
  );
  const uploadUses = uses.filter((u) => /^actions\/upload-artifact@/.test(u));
  check(
    "artifact-upload-step",
    uploadUses.length > 0,
    uploadUses.length
      ? `检测到 artifact 上传 action：${uploadUses.join(", ")}`
      : "缺少 actions/upload-artifact 上传步骤"
  );

  const uploadWindow = uploadUses.length
    ? windows(
        lines,
        (line) => /^\s*(?:-\s*)?uses\s*:\s*actions\/upload-artifact@/.test(line),
        6
      )[0] || ""
    : "";
  const uploadPath = mappingValue(uploadWindow, "path");
  check(
    "artifact-path-sha",
    /\$\{\{\s*steps\.target\.outputs\.sha\s*\}\}/i.test(uploadPath) && /\bcd-/i.test(uploadPath),
    `上传路径=${uploadPath.replace(/\s+/g, " ").trim() || "缺失"}，需包含目标 SHA`
  );

  const evidencePaths = [
    "/var/log/xianbaoju-scheduled-deploy.log",
    "/var/lib/xianbaoju/scheduled-deploy.last",
    "/tmp/xbj-deploy/done/xianbaoju-$SHA.manifest",
  ];
  const missingEvidence = evidencePaths.filter((p) => !text.includes(p));
  const hasVerifyOutput = /\btee\s+["']?artifacts\/cd-/i.test(text) && /PASS/i.test(text);
  check(
    "evidence-fetch",
    /\bscp\s+/i.test(text) && missingEvidence.length === 0 && hasVerifyOutput,
    missingEvidence.length
      ? `缺少回传路径：${missingEvidence.join(", ")}`
      : hasVerifyOutput
        ? "已回传 deploy 日志/状态/manifest 与 verify PASS 输出"
        : "verify-deployment.sh 的 PASS 输出未落盘归档"
  );

  const alwaysUpload = /if\s*:\s*\$\{\{\s*always\(\)/i.test(text);
  const failureCapture = text.includes(PIPESTATUS_NEEDLE) && /set \+e/.test(text);
  const finalFail = /deploy_rc[^\n]*-ne\s*0[\s\S]{0,400}\bexit\s+1\b/.test(text);
  check(
    "failure-evidence-fail",
    alwaysUpload && failureCapture && finalFail,
    !alwaysUpload
      ? "上传步骤需 always()，失败路径也要上传证据"
      : !failureCapture
        ? "部署/验收失败需被捕获为 deploy_rc 而非立即退出"
        : !finalFail
          ? "回传证据后仍需以非零退出码令 job 失败"
          : "失败路径仍回传证据，且最终 exit 1"
  );
  const pipestatusCaptureOk =
    text.includes(PIPESTATUS_NEEDLE) &&
    !/\|\|\s*deploy_rc=\$\?/.test(text) &&
    /set \+e/.test(text) &&
    /tee\s+"\$evidence_dir\/deploy-console\.log"\s*\n\s*deploy_rc=\$\{PIPESTATUS\[0\]\}/i.test(
      text
    );
  check(
    "deploy-pipestatus-capture",
    pipestatusCaptureOk,
    "部署子 shell 必须 set +e 后用 PIPESTATUS[0] 紧跟 tee 捕获 deploy_rc，并回传证据后在最终 ::error:: 带出末条 FAIL"
  );
  const consoleLastFailOk =
    text.includes(CONSOLE_FAIL_NEEDLE) &&
    text.includes("console_last_fail=$(") &&
    /console_last_fail=\$\{console_last_fail:-none\}/.test(text) &&
    /Z FAIL '/.test(text);
  check(
    "deploy-console-last-fail",
    consoleLastFailOk,
    "最终 ::error:: 必须从 deploy-console.log 提取末条 FAIL（console_last_fail=），不得只报 deploy_rc"
  );

  // #49/#50：CD 绿必须等于生产真更新。静态检查以下运行期硬断言仍在 cd.yml 接线里。
  check(
    "evidence-anchor",
    text.includes("/srv/xianbaoju/.deploy-anchor:deploy-anchor"),
    "需回传 .deploy-anchor 作为 SHA 对齐证据"
  );
  check(
    "deploy-console-captured",
    /tee\s+["']?\$?(?:evidence_dir|EVIDENCE_DIR)\/deploy-console\.log/i.test(text),
    "部署 stdout/stderr 必须落盘 deploy-console.log，供 runner 侧硬失败匹配"
  );
  // CD 降权（2026-12-07）：锚点同步支持两种形态——旧 heredoc（ANCHOR_SYNC）
  // 与新 root-owned 固定脚本（anchor-sync.sh）。两种都必须在 cd.yml 中留下
  // 备份/写入模式的字面证据并回传锚点；新形态额外要求调用绝对路径脚本。
  const hasLegacyAnchorSync =
    /ANCHOR_SYNC/.test(text) && /\.bak-cd-\$SHA/.test(text) && /SOURCE=cd-\$SHA/.test(text);
  const hasScriptAnchorSync =
    /sudo[^\n]*\/srv\/xianbaoju\/deploy\/anchor-sync\.sh/.test(text) &&
    !/sudo[^\n]*bash[^\n]*-s[^\n]*ANCHOR_SYNC/.test(text);
  const hasAnchorSync =
    (hasLegacyAnchorSync || hasScriptAnchorSync) &&
    /scp[^\n]*\.deploy-anchor[^\n]*deploy-anchor/.test(text);
  check(
    "anchor-sync",
    hasAnchorSync,
    "成功部署后必须备份并同步 .deploy-anchor，再回传锚点为对齐证据（heredoc 或 root-owned 固定脚本）"
  );
  const skipFail =
    /grep\s+-q\s+['"]SKIP another scheduled deploy holds the lock['"][^\n]*deploy-console\.log/.test(
      text
    ) && /\bexit\s+1\b/.test(text);
  check("skip-fail", skipFail, "本次部署的 SKIP 必须在 deploy-console.log 中被硬匹配并令 job FAIL");
  const incompleteFail =
    /grep\s+-q\s+['"]deploy did not complete['"][^\n]*deploy-console\.log/.test(text) &&
    /\bexit\s+1\b/.test(text);
  check(
    "incomplete-fail",
    incompleteFail,
    "本次部署的 deploy did not complete 必须在 deploy-console.log 中被硬匹配并令 job FAIL"
  );
  const hasShaSources =
    /last_sha\s*=/.test(text) &&
    /anchor_sha\s*=/.test(text) &&
    /manifest_sha\s*=/.test(text) &&
    /runner_sha\s*=/.test(text);
  const hasShaGuard =
    text.includes(
      'if [ "$last_sha" != "$SHA" ] || [ "$manifest_sha" != "$SHA" ] || [ "$runner_sha" != "$SHA" ]'
    ) &&
    text.includes('if [ "$anchor_sha" != "$SHA" ]') &&
    /\bexit\s+1\b/.test(text);
  check(
    "sha-alignment",
    hasShaSources && hasShaGuard,
    "last/anchor/manifest/runner 四个 SHA 必须与触发 SHA 逐字相等，否则 exit 1"
  );
  check(
    "sha-alignment-evidence",
    /deploy-sha-alignment-/.test(text),
    "需落盘四个 SHA 的对齐证据供 artifact 归档"
  );

  // CD 降权 P0（2026-12-07）：CD 私钥不得通过上传任意包取得宿主机 root。
  // runner 侧必须排除并拒绝 deploy/、compose/Dockerfile、链接、绝对路径与 ..，
  // 且用 GitHub Secret 中的 HMAC 密钥把 commit 与包内容绑定；服务端有同口径复核。
  check(
    "archive-exclude-deploy",
    text.includes(ARCHIVE_EXCLUDE_DEPLOY_NEEDLE),
    "git archive 必须排除顶层 deploy/，避免 CD 包覆盖 root/cron 信任脚本"
  );
  check(
    "archive-exclude-compose",
    text.includes(ARCHIVE_EXCLUDE_COMPOSE_NEEDLE),
    "git archive 必须排除顶层 docker-compose.yml，避免 CD 包控制 root docker 编排"
  );
  check(
    "archive-exclude-dockerfile",
    text.includes(ARCHIVE_EXCLUDE_DOCKERFILE_NEEDLE),
    "git archive 必须排除顶层 Dockerfile，避免 CD 包控制 root 构建输入"
  );
  check(
    "package-hmac",
    text.includes(HMAC_ENV_NEEDLE) &&
      text.includes(HMAC_RUNNER_NEEDLE) &&
      text.includes(HMAC_MANIFEST_NEEDLE),
    "CD 包必须由 GitHub Secret 的 HMAC 密钥绑定 commit 与包内容后写入 manifest"
  );
  check(
    "package-entry-guard",
    text.includes(PACKAGE_PATH_GUARD_NEEDLE) && text.includes(PACKAGE_LINK_GUARD_NEEDLE),
    "runner 侧必须拒绝 deploy/、compose/Dockerfile、绝对路径、.. 与符号/硬链接条目"
  );

  const badUses = uses.filter(
    (u) => !/^actions\/(?:checkout|upload-artifact)@/.test(u) && !/^\.\//.test(u)
  );
  check(
    "no-third-party-actions",
    badUses.length === 0,
    badUses.length
      ? `非白名单 action：${badUses.join(", ")}`
      : `uses 共 ${uses.length} 项，均为 checkout/upload-artifact/本地`
  );

  return rows;
}

// 正例：满足全部断言的最小 cd.yml 形态；反例只改一处，逐项confirm检测器不漏检。
const GOOD = [
  "name: CD",
  "",
  "on:",
  "  workflow_run:",
  "    workflows: [CI]",
  "    types: [completed]",
  "  workflow_dispatch:",
  "",
  "concurrency:",
  "  group: cd-${{ github.ref }}",
  "  cancel-in-progress: false",
  "",
  "permissions:",
  "  contents: read",
  "  actions: read",
  "",
  "jobs:",
  "  deploy:",
  "    if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
  "        with:",
  "          fetch-depth: 0",
  "      - name: 双绿门禁",
  "        env:",
  "          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "        run: |",
  '          SHA="${{ github.event.workflow_run.head_sha || github.sha }}"',
  "          deadline=$(( $(date +%s) + 2100 ))",
  "          for WF in ci.yml docker.yml; do",
  "            RESULT=$(gh api \"repos/$GITHUB_REPOSITORY/actions/workflows/$WF/runs?head_sha=$SHA\" --jq '.workflow_runs[0].conclusion')",
  '            [ "$RESULT" = "success" ] || exit 1',
  "          done",
  "      - name: 纯文档 / 空提交判定",
  "        id: docs",
  "        env:",
  "          SHA: ${{ steps.target.outputs.sha }}",
  "          DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}",
  "          DEPLOY_HOST: ${{ secrets.DEPLOY_HOST }}",
  "          DEPLOY_USER: ${{ secrets.DEPLOY_USER }}",
  "          DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}",
  "        run: |",
  "          set -euo pipefail",
  '          : "${DEPLOY_SSH_KEY:?DEPLOY_SSH_KEY 未配置}"',
  '          : "${DEPLOY_HOST:?DEPLOY_HOST 未配置}"',
  '          : "${DEPLOY_USER:?DEPLOY_USER 未配置}"',
  '          key="$RUNNER_TEMP/xbj-docs-key"',
  '          kh="$RUNNER_TEMP/xbj-docs-known-hosts"',
  '          (umask 077; printf \'%s\\n\' "$DEPLOY_SSH_KEY" > "$key")',
  '          chmod 600 "$key"',
  '          trap \'rm -f "$key" "$kh"\' EXIT',
  '          ssh_opts=(-i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15)',
  '          if [ -n "${DEPLOY_KNOWN_HOSTS:-}" ]; then',
  '            (umask 077; printf \'%s\\n\' "$DEPLOY_KNOWN_HOSTS" > "$kh")',
  '            chmod 600 "$kh"',
  '            ssh_opts+=(-o UserKnownHostsFile="$kh" -o StrictHostKeyChecking=yes)',
  "          else",
  "            ssh_opts+=(-o StrictHostKeyChecking=accept-new)",
  "          fi",
  '          remote="${DEPLOY_USER}@${DEPLOY_HOST}"',
  '          anchor_raw=$(ssh "${ssh_opts[@]}" "$remote" "cat /srv/xianbaoju/.deploy-anchor" 2>/dev/null || true)',
  "          LAST=$(printf '%s\\n' \"$anchor_raw\" | sed -n 's/^HEAD=\\([0-9a-f]\\{40\\}\\).*/\\1/p' | head -n 1)",
  "          if ! printf '%s' \"$LAST\" | grep -Eq '^[0-9a-f]{40}$'; then",
  '            echo "::error::无法读取上次部署锚点 HEAD=<40hex>，拒绝猜测窗口"',
  "            exit 1",
  "          fi",
  '          echo "last_anchor=$LAST target_sha=$SHA"',
  "          set +o errexit",
  '          decision_out=$(node scripts/check-cd.mjs --window "$LAST" "$SHA" 2>&1)',
  "          decision_rc=$?",
  "          set -e",
  "          printf '%s\\n' \"$decision_out\"",
  "          decision=$(printf '%s\\n' \"$decision_out\" | tail -n 1)",
  '          case "$decision" in',
  "            decision=skip)",
  '              [ "$decision_rc" -eq 0 ] || { echo "::error::skip rc=$decision_rc"; exit 1; }',
  '              echo "skip=true" >> "$GITHUB_OUTPUT"',
  "              ;;",
  "            decision=deploy)",
  '              [ "$decision_rc" -eq 0 ] || { echo "::error::deploy rc=$decision_rc"; exit 1; }',
  '              echo "::notice::窗口判定=deploy target_sha=$SHA"',
  "              ;;",
  "            decision=reject)",
  '              echo "::error::窗口判定=reject target_sha=$SHA"',
  "              exit 1",
  "              ;;",
  "            *)",
  '              echo "::error::未知窗口判定 decision=$decision rc=$decision_rc"',
  "              exit 1",
  "              ;;",
  "          esac",
  "      - name: 打包",
  "        env:",
  "          DEPLOY_PACKAGE_HMAC: ${{ secrets.DEPLOY_PACKAGE_HMAC }}",
  "        run: |",
  "          mkdir -p release",
  "          PKG=xianbaoju-$SHA.tar.gz",
  "          git -c core.autocrlf=false archive HEAD -- . ':(exclude).env*' ':(exclude)data/' ':(exclude)artifacts/' ':(exclude).git' ':(exclude)deploy/' ':(exclude)docker-compose.yml' ':(exclude)Dockerfile' | tar -x -C release",
  `          if tar -tzf "$PKG" | grep -Eq ${PACKAGE_PATH_GUARD_NEEDLE}; then exit 1; fi`,
  "          if tar -tvzf \"$PKG\" | grep -Eq '^[lh]'; then exit 1; fi",
  '          pkg_hmac=$( { printf \'commit=%s\\n\' "$SHA"; cat "$PKG"; } | openssl dgst -sha256 -hmac "$DEPLOY_PACKAGE_HMAC" -hex | awk \'{print $NF}\' )',
  '          echo "hmac_sha256=$pkg_hmac"',
  "      - name: 部署与验收",
  "        env:",
  "          DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}",
  "          DEPLOY_HOST: ${{ secrets.DEPLOY_HOST }}",
  "          DEPLOY_USER: ${{ secrets.DEPLOY_USER }}",
  "        run: |",
  '          SHA="${{ github.sha }}"',
  '          remote_retry() { local rc attempt=1; until "$@"; do rc=$?; [ "$attempt" -ge 3 ] && return "$rc"; attempt=$((attempt + 1)); sleep 5; done; }',
  "          bash scripts/scheduled-deploy.sh",
  `          ${VERIFY_SUDOERS_NEEDLE} || exit 1`,
  '          EVIDENCE_DIR="artifacts/cd-$SHA"',
  '          mkdir -p "$EVIDENCE_DIR"',
  "          deploy_rc=0",
  "          set +e",
  '          ( bash scripts/scheduled-deploy.sh ) 2>&1 | tee "$EVIDENCE_DIR/deploy-console.log"',
  "          deploy_rc=${PIPESTATUS[0]}",
  '          remote_retry scp /var/log/xianbaoju-scheduled-deploy.log "$EVIDENCE_DIR/scheduled-deploy.log"',
  '          remote_retry scp /var/lib/xianbaoju/scheduled-deploy.last "$EVIDENCE_DIR/scheduled-deploy.last"',
  '          remote_retry scp /tmp/xbj-deploy/done/xianbaoju-$SHA.manifest "$EVIDENCE_DIR/xianbaoju-$SHA.manifest"',
  '          ANCHOR_SPEC="/srv/xianbaoju/.deploy-anchor:deploy-anchor"',
  `          grep -q 'SKIP another scheduled deploy holds the lock' "$EVIDENCE_DIR/deploy-console.log" && exit 1`,
  `          grep -q 'deploy did not complete' "$EVIDENCE_DIR/deploy-console.log" && exit 1`,
  "          last_sha=$(grep -Eo 'sha=[0-9a-f]{40} ok=1' \"$EVIDENCE_DIR/scheduled-deploy.last\" | tail -n 1 | sed 's/^sha=//;s/ ok=1$//')",
  "          manifest_sha=$(sed -n 's/^commit=//p' \"$EVIDENCE_DIR/xianbaoju-$SHA.manifest\" | head -n 1)",
  "          runner_sha=$(sed -n 's/^commit=//p' \"$EVIDENCE_DIR/runner-cd-manifest.txt\" | head -n 1)",
  '          if [ "$last_sha" != "$SHA" ] || [ "$manifest_sha" != "$SHA" ] || [ "$runner_sha" != "$SHA" ]; then exit 1; fi',
  "          ANCHOR_SYNC=1",
  '          cp -p "$anchor" "$anchor.bak-cd-$SHA-$(date -u +%Y%m%dT%H%M%SZ)"',
  '          echo "HEAD=$SHA TAG=none DEPLOYED_AT_UTC=$(date -u +%FT%TZ) SOURCE=cd-$SHA" > "$anchor"',
  '          remote_retry scp /srv/xianbaoju/.deploy-anchor "$EVIDENCE_DIR/deploy-anchor"',
  "          anchor_sha=$(sed -n 's/^HEAD=\\([0-9a-f]\\{40\\}\\).*/\\1/p' \"$EVIDENCE_DIR/deploy-anchor\" | head -n 1)",
  '          if [ "$anchor_sha" != "$SHA" ]; then exit 1; fi',
  '          { echo "target_sha=$SHA"; echo "last_sha=$last_sha"; echo "anchor_sha=$anchor_sha"; echo "manifest_sha=$manifest_sha"; echo "runner_sha=$runner_sha"; } > "$EVIDENCE_DIR/deploy-sha-alignment-$SHA.txt"',
  "          set -o pipefail",
  `          ${VERIFY_SUDOERS_NEEDLE} | tee "artifacts/cd-$SHA/verify-deployment-$SHA.log" || exit 1`,
  '          echo "PASS sha=$SHA verify=deploy/verify-deployment.sh"',
  "          collect_rc=0",
  "          console_last_fail=$(grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z FAIL ' \"$EVIDENCE_DIR/deploy-console.log\" | tail -n 1 || true)",
  '          [ "$deploy_rc" -eq 0 ] && [ "$collect_rc" -eq 0 ] || echo "::error::部署/验收或证据回传失败 console_last_fail=${console_last_fail:-none}"',
  '          if [ "$deploy_rc" -ne 0 ] || [ "$collect_rc" -ne 0 ]; then exit 1; fi',
  "      - name: 归档证据",
  "        if: ${{ always() }}",
  "        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4",
  "        with:",
  "          name: cd-${{ steps.target.outputs.sha }}",
  "          path: artifacts/cd-${{ steps.target.outputs.sha }}/",
].join("\n");

const BAD_CASES = [
  ["trigger-workflow-run", (s) => s.replace("  workflow_run:", "  workflow_never:")],
  ["trigger-ci-workflow", (s) => s.replace("workflows: [CI]", "workflows: [Docker]")],
  [
    "trigger-ci-success",
    (s) =>
      s.replace(
        "github.event.workflow_run.conclusion == 'success'",
        "github.event.workflow_run.conclusion == 'failure'"
      ),
  ],
  ["trigger-workflow-dispatch", (s) => s.replace("  workflow_dispatch:\n", "")],
  ["gate-api-trace", (s) => s.replace("gh api ", "gh nope ")],
  ["gate-same-sha", (s) => s.replace("?head_sha=$SHA", "?per_page=1")],
  [
    "gate-ci-docker-green",
    (s) => s.replace("for WF in ci.yml docker.yml; do", "for WF in ci.yml other.yml; do"),
  ],
  [
    "concurrency",
    (s) =>
      s.replace("concurrency:\n  group: cd-${{ github.ref }}\n  cancel-in-progress: false\n", ""),
  ],
  ["archive-autocrlf", (s) => s.replace("core.autocrlf=false", "core.autocrlf=true")],
  ["exclude-env", (s) => s.replace(":(exclude).env*", ":(exclude)README.md")],
  ["exclude-data", (s) => s.replace(":(exclude)data/", ":(exclude)cache/")],
  ["exclude-artifacts", (s) => s.replace(":(exclude)artifacts/", ":(exclude)tmp/")],
  ["exclude-git", (s) => s.replace(":(exclude).git", ":(exclude).vscode")],
  [
    "secrets-deploy",
    (s) => s.replaceAll("DEPLOY_USER: ${{ secrets.DEPLOY_USER }}", "DEPLOY_USER: deploy"),
  ],
  ["no-hardcoded-key", (s) => `${s}\n          KEY: '-----BEGIN OPENSSH PRIVATE KEY-----'\n`],
  ["no-hardcoded-ip", (s) => `${s}\n          HOST: 43.143.21.3\n`],
  ["no-hardcoded-password", (s) => `${s}\n          PASSWORD: hunter2\n`],
  ["call-scheduled-deploy", (s) => s.replaceAll("scheduled-deploy.sh", "deploy.sh")],
  ["call-verify-deployment", (s) => s.replaceAll("verify-deployment.sh", "check.sh")],
  [
    "verify-sudoers-path",
    (s) =>
      s.replaceAll(
        VERIFY_SUDOERS_NEEDLE,
        "sudo -n env DOMAIN=xianbaoju.com bash /srv/xianbaoju/deploy/verify-deployment.sh"
      ),
  ],
  [
    "verify-sudoers-path",
    (s) =>
      s.replaceAll(
        VERIFY_SUDOERS_NEEDLE,
        "sudo /usr/bin/env DOMAIN=xianbaoju.com /usr/bin/bash /srv/xianbaoju/deploy/verify-deployment.sh"
      ),
  ],
  [
    "verify-sudoers-path",
    (s) =>
      s.replaceAll(
        "/usr/bin/bash /srv/xianbaoju/deploy/verify-deployment.sh",
        "/bin/bash /srv/xianbaoju/deploy/verify-deployment.sh"
      ),
  ],
  [
    "verify-failure-fails",
    (s) =>
      s
        .replaceAll("verify-deployment.sh || exit 1", "verify-deployment.sh || true")
        .replace(
          'if [ "$deploy_rc" -ne 0 ] || [ "$collect_rc" -ne 0 ]; then exit 1; fi',
          'if [ "$deploy_rc" -ne 0 ] || [ "$collect_rc" -ne 0 ]; then exit 0; fi'
        ),
  ],
  [
    "verify-failure-fails",
    (s) =>
      s.replace(
        '| tee "artifacts/cd-$SHA/verify-deployment-$SHA.log" || exit 1',
        '| tee "artifacts/cd-$SHA/verify-deployment-$SHA.log" || true'
      ),
  ],
  [
    "verify-failure-fails",
    (s) =>
      s
        .replaceAll("verify-deployment.sh || exit 1", "verify-deployment.sh || true")
        .replace(
          'echo "PASS sha=$SHA verify=deploy/verify-deployment.sh"',
          'echo "PASS sha=$SHA verify=deploy/verify-deployment.sh || exit 1"'
        ),
  ],
  [
    "double-green-wait-budget",
    (s) => s.replace("deadline=$(( $(date +%s) + 2100 ))", "deadline=$(( $(date +%s) + 900 ))"),
  ],
  [
    "evidence-remote-retry",
    (s) => s.replace(/^ *remote_retry\(\) \{[^\n]*\n/m, "").replaceAll("remote_retry ", ""),
  ],
  ["no-third-party-actions", (s) => `${s}\n      - uses: evilorg/action@v1\n`],
  [
    "artifact-upload-step",
    (s) => s.replace("uses: actions/upload-artifact@", "uses: actions/checkout@"),
  ],
  [
    "artifact-path-sha",
    (s) =>
      s.replace(
        "path: artifacts/cd-${{ steps.target.outputs.sha }}/",
        "path: artifacts/cd-latest/"
      ),
  ],
  [
    "evidence-fetch",
    (s) => s.replace("/var/lib/xianbaoju/scheduled-deploy.last", "/var/lib/xianbaoju/other.last"),
  ],
  ["evidence-fetch", (s) => s.replace(/tee "artifacts\/cd-/u, "cat >/dev/null #")],
  ["failure-evidence-fail", (s) => s.replace("if: ${{ always() }}", "if: ${{ success() }}")],
  [
    "failure-evidence-fail",
    (s) => s.replace("deploy_rc=${PIPESTATUS[0]}", "deploy_rc=${PIPESTATUS[1]}"),
  ],
  [
    "failure-evidence-fail",
    (s) =>
      s.replace(
        'if [ "$deploy_rc" -ne 0 ] || [ "$collect_rc" -ne 0 ]; then exit 1; fi',
        'if [ "$deploy_rc" -ne 0 ] || [ "$collect_rc" -ne 0 ]; then exit 0; fi'
      ),
  ],
  ["deploy-pipestatus-capture", (s) => s.replace("deploy_rc=${PIPESTATUS[0]}", "deploy_rc=$?")],
  ["deploy-pipestatus-capture", (s) => s.replace("          set +e", "          set -e")],
  ["deploy-console-last-fail", (s) => s.replace("console_last_fail=", "last_error=")],
  ["deploy-console-last-fail", (s) => s.replace("Z FAIL '", "Z NEVER '")],
  [
    "evidence-anchor",
    (s) => s.replace("/srv/xianbaoju/.deploy-anchor:deploy-anchor", "/srv/xianbaoju/other:anchor"),
  ],
  [
    "deploy-console-captured",
    (s) => s.replace('tee "$EVIDENCE_DIR/deploy-console.log"', "cat >/dev/null"),
  ],
  [
    "skip-fail",
    (s) => s.replace("grep -q 'SKIP another scheduled deploy holds the lock'", "grep -q 'never'"),
  ],
  ["incomplete-fail", (s) => s.replace("grep -q 'deploy did not complete'", "grep -q 'never'")],
  [
    "skip-fail",
    (s) =>
      s.replaceAll(
        '"$EVIDENCE_DIR/deploy-console.log" && exit 1',
        '"$EVIDENCE_DIR/scheduled-deploy.log" && exit 1'
      ),
  ],
  ["anchor-sync", (s) => s.replace(".bak-cd-$SHA-$(date", ".bak-$SHA-$(date")],
  ["anchor-sync", (s) => s.replace("ANCHOR_SYNC=1", "ANCHOR_MARKER_REMOVED=1")],
  [
    "sha-alignment",
    (s) =>
      s.replace(
        'if [ "$last_sha" != "$SHA" ] || [ "$manifest_sha" != "$SHA" ] || [ "$runner_sha" != "$SHA" ]; then exit 1; fi',
        "if false; then exit 1; fi"
      ),
  ],
  [
    "sha-alignment-evidence",
    (s) => s.replace("deploy-sha-alignment-$SHA.txt", "alignment-$SHA.txt"),
  ],
  ["archive-exclude-deploy", (s) => s.replace(ARCHIVE_EXCLUDE_DEPLOY_NEEDLE, "':(exclude)docs/'")],
  [
    "archive-exclude-compose",
    (s) => s.replace(ARCHIVE_EXCLUDE_COMPOSE_NEEDLE, "':(exclude)README.md'"),
  ],
  [
    "archive-exclude-dockerfile",
    (s) => s.replace(ARCHIVE_EXCLUDE_DOCKERFILE_NEEDLE, "':(exclude)README.md'"),
  ],
  ["package-hmac", (s) => s.replace(HMAC_ENV_NEEDLE, "DEPLOY_PACKAGE_HMAC: plain-value")],
  ["package-hmac", (s) => s.replace(HMAC_MANIFEST_NEEDLE, "hmac_digest=$pkg_hmac")],
  ["package-hmac", (s) => s.replace(HMAC_RUNNER_NEEDLE, 'openssl dgst -sha256 "$PKG"')],
  ["package-entry-guard", (s) => s.replace(PACKAGE_PATH_GUARD_NEEDLE, "'(^|/)data(/|$)'")],
  ["package-entry-guard", (s) => s.replace("grep -Eq '^[lh]'", "grep -Eq '^zz'")],
  // #52：窗口判定接线反例（恢复父提交窗口 / 删 --window / skip 无条件或反向 / 删 reject 失败路径 / 锚点弱化）
  [
    "cd-window-decision",
    (s) =>
      s.replace(
        '          echo "last_anchor=$LAST target_sha=$SHA"',
        '          parent=$(git rev-parse "${SHA}^" 2>/dev/null || true)\n          echo "last_anchor=$LAST target_sha=$SHA"'
      ),
  ],
  [
    "cd-window-decision",
    (s) => s.replace('node scripts/check-cd.mjs --window "$LAST" "$SHA"', "true"),
  ],
  [
    "cd-window-decision",
    (s) =>
      s.replace(
        '          set -euo pipefail\n          : "${DEPLOY_SSH_KEY:?DEPLOY_SSH_KEY 未配置}"',
        '          set -euo pipefail\n          echo "skip=true" >> "$GITHUB_OUTPUT"\n          : "${DEPLOY_SSH_KEY:?DEPLOY_SSH_KEY 未配置}"'
      ),
  ],
  [
    "cd-window-decision",
    (s) => s.replace("            decision=skip)", "            decision=never)"),
  ],
  [
    "cd-window-decision",
    (s) =>
      s.replace(
        "          decision=$(printf '%s\\n' \"$decision_out\" | tail -n 1)",
        "          decision=decision=skip"
      ),
  ],
  [
    "cd-window-decision",
    (s) =>
      s.replace(
        '              echo "::error::窗口判定=reject target_sha=$SHA"\n              exit 1',
        '              echo "::error::窗口判定=reject target_sha=$SHA"'
      ),
  ],
  [
    "cd-window-last-anchor",
    (s) => s.replace('"cat /srv/xianbaoju/.deploy-anchor"', '"cat /srv/xianbaoju/other-anchor"'),
  ],
  [
    "cd-window-last-anchor",
    (s) =>
      s.replace(
        '            echo "::error::无法读取上次部署锚点 HEAD=<40hex>，拒绝猜测窗口"\n            exit 1',
        '            echo "::error::无法读取上次部署锚点 HEAD=<40hex>，拒绝猜测窗口"'
      ),
  ],
  [
    "cd-window-last-anchor",
    (s) => s.replace("s/^HEAD=\\([0-9a-f]\\{40\\}\\)", "s/^HEAD=\\([0-9a-f]\\{39\\}\\)"),
  ],
];

// #52：窗口判定反例（纯函数 windowVerdict 复用 --window 同一判定路径）。
const WINDOW_BAD_CASES = [
  {
    id: "window-code-then-docs-deploy",
    input: {
      last: "1".repeat(40),
      sha: "3".repeat(40),
      isAncestor: true,
      commitFiles: [["src/lib/x.ts"], ["docs/HANDOFF.md"]],
    },
    expect: { decision: "deploy", reason: "runtime-changes", runtime: ["src/lib/x.ts"] },
  },
  {
    id: "window-docs-only-skip",
    input: {
      last: "1".repeat(40),
      sha: "3".repeat(40),
      isAncestor: true,
      commitFiles: [["docs/HANDOFF.md"], ["README.md"]],
    },
    expect: { decision: "skip", reason: "docs-only", runtime: [] },
  },
  {
    id: "window-empty-skip",
    input: {
      last: "1".repeat(40),
      sha: "3".repeat(40),
      isAncestor: true,
      commitFiles: [[]],
    },
    expect: { decision: "skip", reason: "empty-window", runtime: [] },
  },
  {
    id: "window-anchor-not-ancestor-reject",
    input: {
      last: "3".repeat(40),
      sha: "1".repeat(40),
      isAncestor: false,
      commitFiles: [["src/lib/x.ts"]],
    },
    expect: {
      decision: "reject",
      reason: "anchor_not_ancestor",
      rejectKind: "anchor_not_ancestor",
    },
  },
  {
    id: "window-last-equals-sha-skip",
    input: {
      last: "2".repeat(40),
      sha: "2".repeat(40),
      isAncestor: true,
      commitFiles: [["src/lib/x.ts"]],
    },
    expect: { decision: "skip", reason: "already-deployed" },
  },
  {
    id: "window-sha-ancestor-of-last-skip",
    input: {
      last: "2".repeat(40),
      sha: "1".repeat(40),
      isAncestor: false,
      shaIsAncestorOfLast: true,
      commitFiles: [["src/lib/x.ts"]],
    },
    expect: { decision: "skip", reason: "superseded-anchor" },
  },
  {
    id: "window-sha-not-ancestor-of-last-reject",
    input: {
      last: "1".repeat(40),
      sha: "2".repeat(40),
      isAncestor: false,
      shaIsAncestorOfLast: false,
      commitFiles: [["src/lib/x.ts"]],
    },
    expect: {
      decision: "reject",
      reason: "anchor_not_ancestor",
      rejectKind: "anchor_not_ancestor",
    },
  },
  {
    id: "window-nested-md-is-runtime",
    input: {
      last: "1".repeat(40),
      sha: "3".repeat(40),
      isAncestor: true,
      commitFiles: [["src/README.md"]],
    },
    expect: { decision: "deploy", reason: "runtime-changes", runtime: ["src/README.md"] },
  },
  {
    id: "window-invalid-hex-reject",
    input: { last: "abc", sha: "3".repeat(40), isAncestor: true, commitFiles: [] },
    expect: { decision: "reject", reason: "invalid_sha", rejectKind: "invalid_sha" },
  },
];

const DEPLOY_BAD_CASES = [
  [
    "rollback-restore-before-clean",
    (s) =>
      s.replace(
        '  tar -xzf "$CODE_BACKUP" -C "$APP_DIR" || { rm -rf "$tmp" "$allowed"; return 1; }',
        '  find "$APP_DIR" -depth 0 >/dev/null\n  tar -xzf "$CODE_BACKUP" -C "$APP_DIR" || { rm -rf "$tmp" "$allowed"; return 1; }'
      ),
  ],
  [
    "rollback-fallback-exists",
    (s) =>
      s.replace(
        '      tar -xzf "$CODE_BACKUP" -C "$APP_DIR" ||\n        log "ERROR 兜底解包失败，需人工从 $CODE_BACKUP 恢复"',
        '      : ||\n        log "ERROR 兜底解包失败，需人工从 $CODE_BACKUP 恢复"'
      ),
  ],
  [
    "queue-40-hex-canonical",
    (s) =>
      s.replace(
        QUEUE_CANONICAL_NEEDLE,
        "grep -Eq '^/tmp/xbj-deploy/queue/xianbaoju-[0-9a-f]{46}\\.tar\\.gz$'"
      ),
  ],
  [
    "queue-40-hex-canonical",
    (s) =>
      s.replace(
        QUEUE_CANONICAL_NEEDLE,
        "grep -Eq '/tmp/xbj-deploy/queue/xianbaoju-[0-9a-f]{40}\\.tar\\.gz$'"
      ),
  ],
  [
    "queue-40-hex-canonical",
    (s) =>
      s.replace(
        QUEUE_CANONICAL_NEEDLE,
        "grep -Eq '^/tmp/xbj-deploy/queue/xianbaoju-[0-9a-fA-F]{40}\\.tar\\.gz$'"
      ),
  ],
  ["deploy-package-entry-guard", (s) => s.replace(PACKAGE_PATH_GUARD_NEEDLE, "'(^|/)data(/|$)'")],
  ["deploy-package-entry-guard", (s) => s.replace("grep -Eq '^[lh]'", "grep -Eq '^zz'")],
  [
    "deploy-package-hmac",
    (s) => s.replace(HMAC_SECRET_NEEDLE, 'HMAC_SECRET_FILE="/tmp/xbj-deploy/cd-package.hmac"'),
  ],
  ["deploy-package-hmac", (s) => s.replace(HMAC_VERIFY_NEEDLE, 'openssl dgst -sha256 "$PKG"')],
  [
    "deploy-package-hmac",
    (s) =>
      s.replace(
        "manifest_hmac=$(manifest_value hmac_sha256)",
        "manifest_hmac=$(manifest_value sha256)"
      ),
  ],
  ["deploy-hmac-root-only", (s) => s.replace(HMAC_OWNER_NEEDLE, "hmac_owner=$(id -u)")],
  [
    "deploy-hmac-root-only",
    (s) =>
      s.replace(
        '[ "$hmac_owner" = "root:root" ] && [ "$hmac_mode" = "600" ]',
        '[ "$hmac_owner" = "deploy:deploy" ] && [ "$hmac_mode" = "600" ]'
      ),
  ],
  [
    "deploy-no-keep-dir-symlink",
    (s) =>
      s.replace(
        'tar -xzf "$PKG" -C "$APP_DIR" --no-same-owner --no-same-permissions',
        `tar -xzf "$PKG" -C "$APP_DIR" --no-same-owner --no-same-permissions ${KEEP_DIR_SYMLINK_NEEDLE}`
      ),
  ],
  [
    "deploy-compose-trust-root",
    (s) => s.replace(TRUSTED_COMPOSE_NEEDLE, "TRUSTED_COMPOSE=/srv/xianbaoju/docker-compose.yml"),
  ],
  [
    "deploy-compose-trust-root",
    (s) => s.replace(COMPOSE_ARGS_NEEDLE, "COMPOSE_ARGS=(--env-file .env.local)"),
  ],
  ["deploy-home-probe-retry", (s) => s.replace(HOME_LOOP_NEEDLE, "for attempt in 1; do")],
  [
    "deploy-home-probe-retry",
    (s) =>
      s.replace(
        HOME_CURL_NEEDLE,
        "home=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ 2>/dev/null || true)"
      ),
  ],
  ["deploy-home-probe-retry", (s) => s.replace(HOME_FAIL_NEEDLE, '[ "$home" = "200" ] || true')],
  ["deploy-csp-probe-retry", (s) => s.replace(CSP_LOOP_NEEDLE, "for csp_attempt in 1; do")],
  [
    "deploy-csp-probe-retry",
    (s) =>
      s.replace(CSP_CURL_NEEDLE, "csp_out=$(curl -sSI -m 5 http://127.0.0.1/ 2>/dev/null || true)"),
  ],
  ["deploy-csp-probe-retry", (s) => s.replace(CSP_RETRY_LOG_NEEDLE, ":")],
  ["deploy-csp-probe-retry", (s) => s.replace(CSP_OK_NEEDLE, 'if [ "$csp_code" = "200" ]; then')],
  ["deploy-csp-probe-retry", (s) => s.replace(CSP_FAIL_NEEDLE, ":")],
  [
    "deploy-disk-backup-budget",
    (s) =>
      s.replace(
        `${BACKUP_USER_DELETE_GUARD_NEEDLE} ${BACKUP_GZ_TMP_GUARD_NEEDLE}`,
        BACKUP_GZ_TMP_GUARD_NEEDLE
      ),
  ],
  ["deploy-disk-backup-budget", (s) => s.replace(BACKUP_CHOWN_NEEDLE, 'chown 0:0 -- "$tmp"')],
  ["deploy-disk-backup-budget", (s) => s.replace(BACKUP_CHMOD_NEEDLE, 'chmod 644 -- "$tmp"')],
  ["deploy-disk-backup-budget", (s) => s.replace(BACKUP_GZ_EXISTS_NEEDLE, ":")],
  [
    "deploy-disk-hard-gate-unchanged",
    (s) => s.replace(MIN_FREE_NEEDLE, 'MIN_FREE_GB="${MIN_FREE_GB:-6}"'),
  ],
  [
    "deploy-disk-hard-gate-unchanged",
    (s) => s.replace(`{ log "${DISK_HARD_GATE_NEEDLE}"; exit 2; }`, ":"),
  ],
  [
    "deploy-rollback-semantics-unchanged",
    (s) => s.replace(FAIL_FN_NEEDLE, 'fail() { log "FAIL $1"; exit 2; }'),
  ],
  // #63 (2026-12-31)：cron 锚点守卫与回滚隔离的可证伪负例。
  ["deploy-cron-anchor-guard", (s) => s.replace(ANCHOR_SHA_PARSE_NEEDLE, "ANCHOR_SHA_DISABLED=")],
  ["deploy-cron-anchor-guard", (s) => s.replace(ANCHOR_MTIME_NEEDLE, 'stat -c %s "$PKG"')],
  ["deploy-cron-anchor-guard", (s) => s.replace(ANCHOR_LT_NEEDLE, '-gt "$anchor_epoch"')],
  [
    "deploy-cron-anchor-guard",
    (s) => s.replace("SKIP stale package sha=$name_sha", "SKIP stale package removed"),
  ],
  [
    "deploy-rollback-quarantine",
    (s) => s.replace(ROLLBACK_QUARANTINE_NEEDLE, "ROLLBACK quarantined package"),
  ],
  [
    "deploy-rollback-quarantine",
    (s) => s.replace('if [ -f "$PKG" ]; then', 'if [ -g "$PKG" ]; then'),
  ],
];

/** 部署脚本回滚路径的静态护栏：先还原旧文件，再清理新版本独有文件，且失败有真实兜底。 */
function runDeployChecks(raw) {
  const rows = [];
  const check = (id, ok, detail) => rows.push({ id, ok: Boolean(ok), detail });
  let src = raw;
  if (src === undefined) {
    try {
      src = readFileSync(DEPLOY_PATH, "utf8");
    } catch {
      check("rollback-script-readable", false, "deploy/scheduled-deploy.sh 不可读");
      return rows;
    }
  }
  const restoreIdx = src.indexOf("restore_code_exact() {");
  const extractIdx =
    restoreIdx >= 0 ? src.indexOf('tar -xzf "$CODE_BACKUP" -C "$APP_DIR"', restoreIdx) : -1;
  const cleanIdx = restoreIdx >= 0 ? src.indexOf('find "$APP_DIR"', restoreIdx) : -1;
  check(
    "rollback-restore-before-clean",
    restoreIdx >= 0 && extractIdx > restoreIdx && cleanIdx > extractIdx,
    "精确回滚必须先解包旧文件，再按备份清单清理新增文件"
  );
  const warnIdx = src.indexOf("WARN 精确回滚失败");
  const fallbackIdx =
    warnIdx >= 0 ? src.indexOf('tar -xzf "$CODE_BACKUP" -C "$APP_DIR"', warnIdx) : -1;
  check(
    "rollback-fallback-exists",
    warnIdx >= 0 && fallbackIdx > warnIdx,
    "WARN 分支必须紧随真实 tar 兜底解包，不能只写日志"
  );
  const nowIdx = src.indexOf('if [ "${1:-}" = "--now" ]; then');
  const elseIdx = src.indexOf("\nelse\n", nowIdx);
  const canonicalIdx = src.indexOf(QUEUE_CANONICAL_NEEDLE);
  check(
    "queue-40-hex-canonical",
    nowIdx >= 0 && canonicalIdx > nowIdx && (elseIdx < 0 || canonicalIdx < elseIdx),
    "--now 分支必须用锚定的 40 位小写十六进制队列包路径校验（禁止 46 位或未锚定）"
  );
  // 注释不能充当证据：服务端断言只看去掉注释后的代码。
  const text = stripComments(src);
  check(
    "deploy-package-entry-guard",
    text.includes(PACKAGE_PATH_GUARD_NEEDLE) && text.includes(PACKAGE_LINK_GUARD_NEEDLE),
    "服务端解包前必须拒绝 deploy/、compose/Dockerfile、绝对路径、.. 与符号/硬链接条目"
  );
  check(
    "deploy-package-hmac",
    text.includes(HMAC_SECRET_NEEDLE) &&
      text.includes(HMAC_VERIFY_NEEDLE) &&
      text.includes("manifest_hmac=$(manifest_value hmac_sha256)"),
    "服务端必须用硬编码 root-only HMAC 密钥验证 manifest 的 commit 绑定签名后才可解包"
  );
  check(
    "deploy-hmac-root-only",
    text.includes(HMAC_OWNER_NEEDLE) &&
      text.includes(HMAC_MODE_NEEDLE) &&
      text.includes('[ "$hmac_owner" = "root:root" ] && [ "$hmac_mode" = "600" ]'),
    "服务端必须断言 HMAC 密钥 owner=root:root 且 mode=600，否则拒绝部署"
  );
  check(
    "deploy-no-keep-dir-symlink",
    !text.includes(KEEP_DIR_SYMLINK_NEEDLE),
    "root 解包不得使用 --keep-directory-symlink（该选项会保留目录链接并允许穿越）"
  );
  check(
    "deploy-compose-trust-root",
    text.includes(TRUSTED_COMPOSE_NEEDLE) && text.includes(COMPOSE_ARGS_NEEDLE),
    "build/up 必须读取 root-owned 固定 compose，而不是包内 compose"
  );
  const homeLoopIdx = text.indexOf(HOME_LOOP_NEEDLE);
  const homeCurlIdx = text.indexOf(HOME_CURL_NEEDLE);
  const homeRetryLogIdx = text.indexOf(HOME_RETRY_LOG_NEEDLE);
  const homeDoneIdx = homeLoopIdx >= 0 ? text.indexOf("\ndone", homeLoopIdx) : -1;
  const homeFailIdx = text.indexOf(HOME_FAIL_NEEDLE);
  check(
    "deploy-home-probe-retry",
    homeLoopIdx >= 0 &&
      homeCurlIdx > homeLoopIdx &&
      homeRetryLogIdx > homeCurlIdx &&
      homeDoneIdx > homeRetryLogIdx &&
      homeFailIdx > homeDoneIdx,
    'home 探针必须是有界重试（1 2 3 + curl -m 8 + HOME_RETRY 日志），持续失败仍 fail "home=$home" 触发回滚'
  );
  const cspLoopIdx = text.indexOf(CSP_LOOP_NEEDLE);
  const cspCurlIdx = text.indexOf(CSP_CURL_NEEDLE);
  const cspRetryLogIdx = text.indexOf(CSP_RETRY_LOG_NEEDLE);
  const cspOkIdx = text.indexOf(CSP_OK_NEEDLE);
  const cspDoneIdx = cspLoopIdx >= 0 ? text.indexOf("\ndone", cspLoopIdx) : -1;
  const cspFailIdx = text.indexOf(CSP_FAIL_NEEDLE);
  const activeCommitIdx = text.indexOf(
    'printf \'%s|%s\\n\' "$STANDBY_NAME" "$STANDBY_PORT" > "$ACTIVE_FILE"'
  );
  const cspProbeOk =
    cspLoopIdx > homeFailIdx &&
    cspCurlIdx > cspLoopIdx &&
    cspCurlIdx < cspDoneIdx &&
    cspRetryLogIdx > cspCurlIdx &&
    cspRetryLogIdx < cspDoneIdx &&
    cspOkIdx > cspCurlIdx &&
    cspOkIdx < cspRetryLogIdx &&
    cspFailIdx > cspDoneIdx &&
    cspFailIdx < activeCommitIdx &&
    !text.includes("curl -sSI");
  check(
    "deploy-csp-probe-retry",
    cspProbeOk,
    'CSP 探针必须 GET + 3 次有界重试（--connect-timeout 3 --max-time 15 + CSP_RETRY 日志 + HTTP 200 且非空 enforce CSP），3 次全失败仍 fail "CSP header missing" 触发回滚'
  );
  const diskLowIdx = text.indexOf(DISK_LOW_NEEDLE);
  const compactFnIdx = text.indexOf(BACKUP_COMPACT_FN_NEEDLE);
  const backupDirIdx = text.indexOf(BACKUP_DIR_NEEDLE);
  const whitelistIdx = text.indexOf(BACKUP_DB_WHITELIST_NEEDLE);
  const userDeleteIdx = text.indexOf(BACKUP_USER_DELETE_GUARD_NEEDLE);
  const gzTmpIdx = text.indexOf(BACKUP_GZ_TMP_GUARD_NEEDLE);
  const gzExistsIdx = text.indexOf(BACKUP_GZ_EXISTS_NEEDLE);
  const chmodIdx = text.indexOf(BACKUP_CHMOD_NEEDLE);
  const chownIdx = text.indexOf(BACKUP_CHOWN_NEEDLE);
  const compactCallIdx = text.indexOf(BACKUP_COMPACT_CALL_NEEDLE);
  const hardGateIdx = text.indexOf(DISK_HARD_GATE_NEEDLE);
  check(
    "deploy-disk-backup-budget",
    diskLowIdx >= 0 &&
      compactFnIdx > diskLowIdx &&
      backupDirIdx > compactFnIdx &&
      whitelistIdx > backupDirIdx &&
      userDeleteIdx > whitelistIdx &&
      gzTmpIdx > userDeleteIdx &&
      gzExistsIdx > gzTmpIdx &&
      chmodIdx > gzExistsIdx &&
      chownIdx > chmodIdx &&
      compactCallIdx > chownIdx &&
      compactCallIdx < hardGateIdx,
    "DISK_LOW 分支必须调用备份目录预算守护：白名单旧 .db、跳过 zhxb-user-delete-* / *.gz.tmp / 已存在 .db.gz、临时文件 chmod 600 + chown 999:999"
  );
  const minFreeDefaults = text.match(/MIN_FREE_GB="\$\{MIN_FREE_GB:-\d+\}"/gu) || [];
  check(
    "deploy-disk-hard-gate-unchanged",
    text.includes(MIN_FREE_NEEDLE) &&
      text.includes(DISK_HARD_GATE_NEEDLE) &&
      minFreeDefaults.length === 1,
    "磁盘硬门禁不得放宽：MIN_FREE_GB 默认 12 且 prune 后仍不足必须 FAIL 退出"
  );
  check(
    "deploy-rollback-semantics-unchanged",
    text.includes(FAIL_FN_NEEDLE) &&
      text.includes(ROLLBACK_TAG_NEEDLE) &&
      text.includes('printf \'%s|%s\\n\' "$ACTIVE_NAME" "$ACTIVE_PORT" > "$ACTIVE_FILE" || true'),
    "失败仍必须走 fail→rollback→exit 2，并恢复 active 指针与 rollback 镜像 tag"
  );
  // #63 (2026-12-31)：cron 锚点守卫——锚点解析、SHA 相等 / 包 mtime 两条件、
  // 移入 stale-packages 并 SKIP 的完整链，且必须位于 manifest/HMAC 校验之前。
  const staleDirIdx = text.indexOf(STALE_DIR_NEEDLE);
  const manifestDefIdx = text.indexOf('MANIFEST="${PKG%.tar.gz}.manifest"');
  const anchorShaIdx = text.indexOf(ANCHOR_SHA_PARSE_NEEDLE);
  const anchorAtIdx = text.indexOf(ANCHOR_AT_PARSE_NEEDLE);
  const anchorEqIdx = text.indexOf(ANCHOR_EQ_NEEDLE);
  const anchorMtimeIdx = text.indexOf(ANCHOR_MTIME_NEEDLE);
  const anchorLtIdx = text.indexOf(ANCHOR_LT_NEEDLE);
  const staleMvIdx = text.indexOf(STALE_MV_NEEDLE);
  const staleSkipIdx = text.indexOf(STALE_SKIP_LOG_NEEDLE);
  const staleExitIdx = staleSkipIdx >= 0 ? text.indexOf("exit 0", staleSkipIdx) : -1;
  const forbiddenPathsIdx = text.indexOf("FAIL package contains forbidden paths");
  check(
    "deploy-cron-anchor-guard",
    staleDirIdx >= 0 &&
      anchorShaIdx > manifestDefIdx &&
      anchorAtIdx > anchorShaIdx &&
      anchorEqIdx > anchorAtIdx &&
      anchorMtimeIdx > anchorEqIdx &&
      anchorLtIdx > anchorMtimeIdx &&
      staleMvIdx > anchorLtIdx &&
      staleSkipIdx > staleMvIdx &&
      staleExitIdx > staleSkipIdx &&
      staleSkipIdx < forbiddenPathsIdx,
    "cron 分支必须在 manifest/HMAC 校验前解析 .deploy-anchor，包 SHA=锚点 HEAD 或包 mtime 早于锚点部署时间即移入 stale-packages 并 SKIP（防降级部署）"
  );
  // #63 (2026-12-31)：rollback 必须把失败包与其 manifest 移出 queue 隔离。
  const rollbackFnIdx = text.indexOf("rollback() {");
  const rollbackGuardIdx =
    rollbackFnIdx >= 0 ? text.indexOf('if [ -f "$PKG" ]; then', rollbackFnIdx) : -1;
  const rollbackMvIdx =
    rollbackGuardIdx >= 0 ? text.indexOf(STALE_MV_NEEDLE, rollbackGuardIdx) : -1;
  const rollbackQuarantineIdx =
    rollbackFnIdx >= 0 ? text.indexOf(ROLLBACK_QUARANTINE_NEEDLE, rollbackFnIdx) : -1;
  const rollbackDoneIdx = text.indexOf('log "ROLLBACK done"');
  check(
    "deploy-rollback-quarantine",
    rollbackFnIdx >= 0 &&
      rollbackGuardIdx > rollbackFnIdx &&
      rollbackMvIdx > rollbackGuardIdx &&
      rollbackQuarantineIdx > rollbackMvIdx &&
      rollbackQuarantineIdx < rollbackDoneIdx,
    "rollback() 必须把失败包与 manifest 移出 queue 隔离到 stale-packages（只隔离不删除），防止 cron 再次消费滞留旧包"
  );
  check(
    "deploy-stale-quarantine-dir",
    staleDirIdx >= 0 && text.includes('mkdir -p "$STALE_DIR"'),
    "必须定义 STATE_DIR/stale-packages 隔离目录（只隔离不删除）"
  );
  return rows;
}

/** sudoers 的 * 会匹配 /，所以白名单参数必须是 40 位 hex 精确匹配，不得留任何 *。 */
function runSudoersChecks(text) {
  const rows = [];
  const check = (id, ok, detail) => rows.push({ id, ok, detail });
  const commandLines = text.split(/\r?\n/u).filter((line) => /^deploy\s+ALL=\(root\)/u.test(line));
  const count = (needle) => text.split(needle).length - 1;
  check(
    "sudoers-no-broad-wildcard",
    commandLines.length > 0 && commandLines.every((line) => !line.includes("*")),
    "sudoers 命令行不得含 *（sudoers 的 * 可匹配 /，允许路径穿越写 /etc/sudoers.d）"
  );
  check(
    "sudoers-evidence-exact",
    count(SUDOERS_EVIDENCE_NEEDLE) >= 6 && !/evidence-\*/u.test(text),
    `证据暂存目录必须逐处写满 40 位 hex（当前 ${count(SUDOERS_EVIDENCE_NEEDLE)} 处），禁止 evidence-*`
  );
  check(
    "sudoers-evidence-file-exact",
    SUDOERS_EVIDENCE_FILE_NEEDLES.every((needle) => text.includes(needle)),
    "四个证据文件目标必须写成 evidence-<40hex>/<固定文件名>，只写目录会让 CD 回传被 sudoers 拒绝"
  );
  check(
    "sudoers-queue-exact",
    text.includes(SUDOERS_QUEUE_NEEDLE) && !/xianbaoju-\*\.tar\.gz/u.test(text),
    "部署包参数必须是 40 位 hex 精确匹配，禁止 xianbaoju-*.tar.gz"
  );
  check(
    "sudoers-manifest-exact",
    text.includes(SUDOERS_MANIFEST_NEEDLE) && !/xianbaoju-\*\.manifest/u.test(text),
    "manifest 参数必须是 40 位 hex 精确匹配，禁止 xianbaoju-*.manifest"
  );
  check(
    "sudoers-anchor-exact",
    text.includes(SUDOERS_ANCHOR_NEEDLE) && !/anchor-sync\.sh\s+\[0-9a-f\]\*/u.test(text),
    "锚点同步参数必须是 40 位 hex 精确匹配，禁止 [0-9a-f]*"
  );
  check(
    "sudoers-verify-path",
    text.includes(SUDOERS_VERIFY_NEEDLE),
    "验收脚本必须按固定绝对路径调用，避免 sudoers 白名单外的相对路径"
  );
  check(
    "sudoers-defaults",
    text.includes("Defaults:deploy env_reset") && text.includes("secure_path="),
    "deploy 的 sudoers 必须重置环境并固定 secure_path"
  );
  return rows;
}

const SUDOERS_BAD_CASES = [
  [
    "sudoers-evidence-exact",
    (s) => s.replaceAll(SUDOERS_EVIDENCE_NEEDLE, "/tmp/xbj-deploy/evidence-*"),
  ],
  ...SUDOERS_EVIDENCE_FILE_NEEDLES.map((needle) => [
    "sudoers-evidence-file-exact",
    (s) => s.replace(needle, needle.replace(HEX40_PATTERN, "*")),
  ]),
  [
    "sudoers-queue-exact",
    (s) => s.replace(SUDOERS_QUEUE_NEEDLE, "/tmp/xbj-deploy/queue/xianbaoju-*.tar.gz"),
  ],
  [
    "sudoers-manifest-exact",
    (s) => s.replace(SUDOERS_MANIFEST_NEEDLE, "/tmp/xbj-deploy/done/xianbaoju-*.manifest"),
  ],
  [
    "sudoers-anchor-exact",
    (s) => s.replace(SUDOERS_ANCHOR_NEEDLE, "/srv/xianbaoju/deploy/anchor-sync.sh [0-9a-f]*"),
  ],
  [
    "sudoers-verify-path",
    (s) => s.replace(SUDOERS_VERIFY_NEEDLE, "bash /srv/xianbaoju/deploy/verify-deployment.sh"),
  ],
  [
    "sudoers-no-broad-wildcard",
    (s) =>
      `${s}\ndeploy ALL=(root) NOPASSWD: /usr/bin/install -m 644 /tmp/xbj-deploy/done/xianbaoju-*.manifest /tmp/xbj-deploy/evidence-*\n`,
  ],
];

function runSelfTest() {
  const baseline = runChecks(GOOD);
  const baselineOk = baseline.every((row) => row.ok);
  const checks = [
    {
      id: "baseline-good",
      ok: baselineOk,
      detail: baselineOk ? "正例全绿" : "正例自身有 FAIL，自测无效",
    },
  ];
  const loopback = runChecks(
    `${GOOD}\n          curl -fsS http://127.0.0.1:3000/api/health\n`
  ).find((r) => r.id === "no-hardcoded-ip");
  const loopbackOk = Boolean(loopback && loopback.ok);
  checks.push({
    id: "loopback-exempt",
    ok: loopbackOk,
    detail: loopbackOk ? "回环探活未被误判" : "回环探活被误判为明文 IP",
  });
  let caught = 0;
  for (const [id, mutate] of BAD_CASES) {
    const bad = mutate(GOOD);
    const row = runChecks(bad).find((r) => r.id === id);
    const hit = Boolean(row && !row.ok);
    checks.push({ id, ok: hit, detail: hit ? "_BAD_ 反例被抓" : "_BAD_ 反例漏检" });
    if (hit) caught += 1;
  }
  const deploySrc = readFileSync(DEPLOY_PATH, "utf8");
  const deployBaseline = runDeployChecks(deploySrc);
  const deployBaselineOk = deployBaseline.every((row) => row.ok);
  checks.push({
    id: "deploy-baseline",
    ok: deployBaselineOk,
    detail: deployBaselineOk ? "回滚护栏正例全绿" : "回滚护栏正例有 FAIL，自测无效",
  });
  let deployCaught = 0;
  for (const [id, mutate] of DEPLOY_BAD_CASES) {
    const bad = mutate(deploySrc);
    const row = runDeployChecks(bad).find((r) => r.id === id);
    const hit = Boolean(row && !row.ok);
    checks.push({ id, ok: hit, detail: hit ? "_BAD_ 反例被抓" : "_BAD_ 反例漏检" });
    if (hit) deployCaught += 1;
  }
  const sudoersSrc = readFileSync(SUDOERS_PATH, "utf8");
  const sudoersBaseline = runSudoersChecks(sudoersSrc);
  const sudoersBaselineOk = sudoersBaseline.every((row) => row.ok);
  checks.push({
    id: "sudoers-baseline",
    ok: sudoersBaselineOk,
    detail: sudoersBaselineOk ? "sudoers 模板正例全绿" : "sudoers 模板正例有 FAIL，自测无效",
  });
  let sudoersCaught = 0;
  for (const [id, mutate] of SUDOERS_BAD_CASES) {
    const bad = mutate(sudoersSrc);
    const row = runSudoersChecks(bad).find((r) => r.id === id);
    const hit = Boolean(row && !row.ok);
    checks.push({ id, ok: hit, detail: hit ? "_BAD_ 反例被抓" : "_BAD_ 反例漏检" });
    if (hit) sudoersCaught += 1;
  }
  let windowCaught = 0;
  for (const { id, input, expect } of WINDOW_BAD_CASES) {
    const v = windowVerdict(input);
    const runtimeOk =
      !expect.runtime || JSON.stringify(v.runtime) === JSON.stringify(expect.runtime);
    const hit =
      v.decision === expect.decision &&
      v.reason === expect.reason &&
      (!expect.rejectKind || v.rejectKind === expect.rejectKind) &&
      runtimeOk;
    checks.push({
      id,
      ok: hit,
      detail: hit
        ? `窗口判定 ${v.decision} (${v.reason}) 符合预期`
        : `窗口判定不符：got=${v.decision}/${v.reason} expect=${expect.decision}/${expect.reason}`,
    });
    if (hit) windowCaught += 1;
  }
  const totalCases =
    BAD_CASES.length + DEPLOY_BAD_CASES.length + SUDOERS_BAD_CASES.length + WINDOW_BAD_CASES.length;
  const ok =
    baselineOk &&
    loopbackOk &&
    deployBaselineOk &&
    sudoersBaselineOk &&
    caught === BAD_CASES.length &&
    deployCaught === DEPLOY_BAD_CASES.length &&
    sudoersCaught === SUDOERS_BAD_CASES.length &&
    windowCaught === WINDOW_BAD_CASES.length;
  const failed = checks.filter((row) => !row.ok).length;
  console.log("CD 门禁自测（内存 _BAD_ 样本，不写盘）");
  for (const row of checks)
    console.log(`${row.ok ? "PASS" : "FAIL"} ${row.id.padEnd(24)} ${row.detail}`);
  console.log(
    `结果：${ok ? "PASS" : "FAIL"}（反例 ${caught + deployCaught + sudoersCaught + windowCaught}/${totalCases} 被正确捕获）`
  );
  return { mode: "self-test", ok, failed, checks, baseline };
}

function persist(evidence) {
  if (!outPath) return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.log(`证据已写入：${relative(ROOT, outPath)}`);
}

function main() {
  const windowIdx = argv.indexOf("--window");
  if (windowIdx >= 0) {
    process.exit(runWindowMode(argv[windowIdx + 1], argv[windowIdx + 2]));
  }
  if (selfTest) {
    const evidence = runSelfTest();
    if (asJson) console.log(JSON.stringify(evidence, null, 2));
    persist(evidence);
    process.exit(evidence.ok ? 0 : 1);
  }

  let src = "";
  let sudoersSrc = "";
  let readError = "";
  let readErrorFile = CD_PATH;
  try {
    src = readFileSync(CD_PATH, "utf8");
    sudoersSrc = readFileSync(SUDOERS_PATH, "utf8");
  } catch (err) {
    readErrorFile = readErrorFile === CD_PATH && !src ? CD_PATH : SUDOERS_PATH;
    readError = String(err?.message || err);
  }
  if (readError) {
    const evidence = {
      mode: "full",
      ok: false,
      failed: 1,
      checks: [
        { id: "cd-file", ok: false, detail: `${relative(ROOT, readErrorFile)}：${readError}` },
      ],
    };
    console.error(`[cd] FAIL 无法读取 ${relative(ROOT, readErrorFile)}：${readError}`);
    if (asJson) console.log(JSON.stringify(evidence, null, 2));
    persist(evidence);
    process.exit(2);
  }

  const checks = [
    { id: "cd-file", ok: true, detail: relative(ROOT, CD_PATH) },
    { id: "sudoers-file", ok: true, detail: relative(ROOT, SUDOERS_PATH) },
    ...runChecks(src),
    ...runDeployChecks(),
    ...runSudoersChecks(sudoersSrc),
  ];
  const failedRows = checks.filter((row) => !row.ok);
  const evidence = { mode: "full", ok: failedRows.length === 0, failed: failedRows.length, checks };
  if (!asJson) {
    console.log(`CD 静态门禁  ${relative(ROOT, CD_PATH)}`);
    for (const row of checks)
      console.log(`${row.ok ? "OK  " : "FAIL"} ${row.id.padEnd(24)} ${row.detail}`);
    console.log(
      `结果：${evidence.ok ? "PASS" : "FAIL"}（${checks.length - failedRows.length}/${checks.length}）`
    );
  } else {
    console.log(JSON.stringify(evidence, null, 2));
  }
  persist(evidence);
  process.exit(evidence.ok ? 0 : 1);
}

main();
