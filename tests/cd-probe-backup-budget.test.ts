/**
 * #57/#58 蓝绿部署脚本（home 探针有界重试 / DISK_LOW 备份预算）静态不变量回归。
 *
 * 只读 deploy/scheduled-deploy.sh 与 scripts/check-cd.mjs 源码做正则/子串断言，
 * 不调用真实部署、不连生产；同步校验 CD 门禁的反例与同名判定是否落地。
 *
 * 本文件未列入 package.json scripts.test（信任根不可改），通过
 * tests/migrations-expiry.test.ts 顶部 side-effect import 纳入 npm test。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

const DEPLOY = readSrc("deploy/scheduled-deploy.sh");
const CHECKER = readSrc("scripts/check-cd.mjs");

/** 去 shell 整行注释，避免注释里的旧写法造成假绿或假红。 */
const DEPLOY_CODE = DEPLOY.split(/\r?\n/)
  .map((line) => line.replace(/(^|\s)#.*$/, ""))
  .join("\n");

function sliceBetween(src: string, start: string, end: string, label: string): string {
  const from = src.indexOf(start);
  assert.ok(from >= 0, `${label}：缺少起点 ${start}`);
  const rest = src.slice(from + start.length);
  const to = rest.indexOf(end);
  assert.ok(to >= 0, `${label}：缺少终点 ${end}`);
  return rest.slice(0, to);
}

function diskLowBranch(): string {
  const start = 'if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ]; then';
  const from = DEPLOY_CODE.indexOf(start);
  assert.ok(from >= 0, "DISK_LOW 分支入口缺失");
  const rest = DEPLOY_CODE.slice(from + start.length);
  const gate = rest.indexOf('[ "${free_gb:-0}" -ge "$MIN_FREE_GB" ]');
  const fi = rest.indexOf("\nfi");
  const end = gate >= 0 ? gate : fi >= 0 ? fi + 3 : rest.length;
  return DEPLOY_CODE.slice(from, from + start.length + end);
}

test('#57 home 探针有界重试（3 次），保留 -m 8 与 fail "home=$home"', () => {
  // 兼容等价写法：for _ in $(seq 1 3) 或 for attempt in 1 2 3；关键是 3 次有界。
  const retry =
    /(?:for\s+_\s+in\s+\$\(\s*seq\s+1\s+3\s*\)|for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\s+1\s+2\s+3)\s*;\s*do([\s\S]*?)\bdone/.exec(
      DEPLOY_CODE
    );
  assert.ok(retry, "home 探针必须使用有界 3 次重试（seq 1 3 或 1 2 3）");
  assert.match(retry[1], /home=\$\(/, "home 探针取值必须在重试循环内");
  assert.match(
    retry[1],
    /curl\s+-s\s+-o\s+\/dev\/null\s+-m\s+8\b/,
    "home 探针必须保留 curl -s -o /dev/null -m 8"
  );
  assert.match(retry[1], /\[\s*"\$home"\s*=\s*"200"\s*\]\s*&&\s*break/, "HTTP 200 才跳出重试");
  assert.equal(
    (DEPLOY_CODE.match(/curl\s+-s\s+-o\s+\/dev\/null\s+-m\s+8\b/g) || []).length,
    1,
    "-m 8 的 home 探针只能出现在有界重试循环内，不能残留单次裸探针"
  );
  const after = DEPLOY_CODE.slice(
    retry.index + retry[0].length,
    retry.index + retry[0].length + 240
  );
  assert.match(
    after,
    /\[\s*"\$home"\s*=\s*"200"\s*\]\s*\|\|\s*fail\s+"home=\$home"/,
    '三次重试仍失败必须 fail "home=$home"'
  );
});

test("#57 front door health 的 seq 1 12 与 nginx -s reload 未被改动", () => {
  assert.match(
    DEPLOY_CODE,
    /for\s+_\s+in\s+\$\(\s*seq\s+1\s+12\s*\);\s*do[\s\S]{0,400}?curl\s+-s\s+-o\s+\/dev\/null\s+-m\s+5[\s\S]{0,240}?\[\s*"\$code"\s*=\s*"200"\s*\]\s*\|\|\s*fail\s+"front door health=\$code"/,
    "front door health 必须保留 12 次有界重试与失败即 fail"
  );
  assert.match(
    DEPLOY_CODE,
    /nginx\s+-s\s+reload\s*\|\|\s*fail\s+"nginx reload"/,
    "nginx -s reload 失败必须 fail"
  );
});

test("#58 MIN_FREE_GB 默认值与最终磁盘硬门槛不变", () => {
  assert.match(
    DEPLOY_CODE,
    /^MIN_FREE_GB="\$\{MIN_FREE_GB:-12\}"$/m,
    'MIN_FREE_GB="${MIN_FREE_GB:-12}" 必须保持不变'
  );
  assert.match(
    DEPLOY_CODE,
    /\[\s*"\$\{free_gb:-0\}"\s*-ge\s*"\$MIN_FREE_GB"\s*\]\s*\|\|/,
    "最终磁盘硬门槛断言必须保留"
  );
  assert.match(
    DEPLOY_CODE,
    /FAIL disk free \$\{free_gb\}GB < \$\{MIN_FREE_GB\}GB after conservative prune/,
    "最终 FAIL 文案必须保持不变"
  );
});

test("#58 DISK_LOW 分支按保守预算清理备份，禁止删除 .db.gz 备份本体", () => {
  const low = diskLowBranch();
  const invariants: ReadonlyArray<readonly [string, RegExp]> = [
    [
      "BACKUP_DIR 指向 $APP_DIR/backups",
      /\b(?:BACKUP_DIR|backup_dir)="(?:\$\{(?:BACKUP_DIR|backup_dir):-)?\$APP_DIR\/backups"/,
    ],
    ["700 与 999 权限组合", /700[\s\S]{0,160}999|999[\s\S]{0,160}700/],
    ["排除用户删除任务备份", /!\s+-name\s+'zhxb-user-delete-\*'/],
    ["只处理 5 分钟前的备份", /-mmin\s+\+5\b/],
    ["chmod 600", /\bchmod\s+600\b/],
    ["chown 999:999", /\bchown\s+999:999\b/],
    ["gzip -t 完整性校验", /\bgzip\s+-t\b/],
    ["mv -n 不覆盖归档", /\bmv\s+-n\b/],
  ];
  for (const [label, re] of invariants) {
    assert.match(low, re, `DISK_LOW 分支缺少 ${label} 不变量`);
  }
  assert.doesNotMatch(
    DEPLOY_CODE,
    /rm\s+-f\s+--\s+"\$BACKUP_DIR"\/\*\.db\.gz/,
    '不得出现 rm -f -- "$BACKUP_DIR"/*.db.gz'
  );
  assert.doesNotMatch(
    DEPLOY_CODE,
    /\brm\s+(?:-[a-zA-Z]+\s+)*[^\n]*\.db\.gz\b/,
    "部署脚本不得出现删除 .db.gz 的语句"
  );
  assert.doesNotMatch(
    DEPLOY_CODE,
    /\bfind\s+[^\n]*\.db\.gz[^\n]*-(?:delete\b|exec\s+rm\b)/,
    "部署脚本不得用 find -delete/-exec rm 删除 .db.gz"
  );
});

test("check-cd.mjs 同步三个负测 id：DEPLOY_BAD_CASES 与 runDeployChecks", () => {
  const badCases = sliceBetween(CHECKER, "const DEPLOY_BAD_CASES = [", "\n];", "DEPLOY_BAD_CASES");
  const fn = sliceBetween(CHECKER, "function runDeployChecks(raw) {", "\n}\n", "runDeployChecks");
  const ids = [
    "deploy-home-probe-retry",
    "deploy-disk-backup-budget",
    "deploy-disk-hard-gate-unchanged",
  ];
  for (const id of ids) {
    assert.match(badCases, new RegExp(`["']${id}["']`), `DEPLOY_BAD_CASES 缺少反例 ${id}`);
    assert.match(
      fn,
      new RegExp(`check\\(\\s*["']${id}["']`),
      `runDeployChecks 缺少同名 check(${id})`
    );
  }
  assert.match(
    CHECKER,
    /for\s*\(\s*const\s*\[id,\s*mutate\]\s*of\s*DEPLOY_BAD_CASES\s*\)/,
    "自测必须遍历 DEPLOY_BAD_CASES 执行反例"
  );
});

// egress-guard.sh apply 的原子/可回滚切换：用 stub ip/docker/iptables 在临时目录复现
// 「del_all 后第 2 条 -A 返回 1」的真实故障，断言失败不留半套出站闸门、旧规则集原样保留。
function findBash(): string | undefined {
  if (process.env.BASH_BIN && fs.existsSync(process.env.BASH_BIN)) return process.env.BASH_BIN;
  // Windows 上 PATH 中的 bash.exe 可能是 PortableGit\bin 的 Cygwin 版，
  // 它与下方 stub 的 MSYS POSIX PATH 不兼容；优先选 Git Bash 的 usr\bin\bash.exe。
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Users\\Administrator\\.workbuddy\\binaries\\PortableGit\\versions\\1.3.0\\usr\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        ]
      : [];
  const explicit = candidates.find((c) => fs.existsSync(c));
  if (explicit) return explicit;
  if (spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0) return "bash";
  return undefined;
}

const STUB_IPTABLES = `#!/usr/bin/env bash
set -u
echo "$*" >> "$STUB_LOG"
case "$1" in
  -S)
    printf '%s\\n' '-P DOCKER-USER ACCEPT'
    cat "$STUB_BASE" "$STUB_STATE"
    ;;
  -L)
    n=0
    printf '%s\\n' 'Chain DOCKER-USER (1 references)' 'num  target  prot  opt  source  destination'
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      n=$((n + 1))
      printf '%s  %s\\n' "$n" "$(printf '%s\\n' "$line" | sed 's#-m comment --comment "xbj-egress"#/* xbj-egress */#')"
    done < <(cat "$STUB_BASE" "$STUB_STATE")
    ;;
  -A)
    shift 2
    count=$(( $(cat "$STUB_COUNTER") + 1 ))
    printf '%s\\n' "$count" > "$STUB_COUNTER"
    if [ -n "\${STUB_FAIL_AT:-}" ] && [ "$count" -eq "$STUB_FAIL_AT" ]; then
      echo "stub iptables: forced -A failure #$count" >&2
      exit 1
    fi
    opts=""
    jump=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-m" ] && [ "\${2:-}" = "comment" ]; then
        shift 2
      elif [ "$1" = "--comment" ] && [ "$#" -ge 2 ]; then
        opts="$opts -m comment --comment \\"$2\\""
        shift 2
      elif [ "$1" = "-j" ] && [ "$#" -ge 2 ]; then
        jump="-j $2"
        shift 2
      else
        opts="$opts $1"
        shift
      fi
    done
    printf '%s\\n' "-A DOCKER-USER$opts $jump" >> "$STUB_STATE"
    ;;
  -D)
    base_count=0
    while IFS= read -r bline; do
      [ -n "$bline" ] && base_count=$((base_count + 1))
    done < "$STUB_BASE"
    target_file="$STUB_STATE"
    idx="$3"
    if [ "$3" -le "$base_count" ]; then
      target_file="$STUB_BASE"
    else
      idx=$(($3 - base_count))
    fi
    n=0
    : > "$target_file.tmp"
    while IFS= read -r line; do
      n=$((n + 1))
      [ "$n" -eq "$idx" ] || printf '%s\\n' "$line" >> "$target_file.tmp"
    done < "$target_file"
    mv -f "$target_file.tmp" "$target_file"
    ;;
  *) echo "stub iptables: unexpected args: $*" >&2; exit 2 ;;
esac
`;

function setupEgressStub(initialMarkRules: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-egress-stub-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const state = path.join(dir, "state.txt");
  const base = path.join(dir, "base.txt");
  const counter = path.join(dir, "counter");
  const log = path.join(dir, "log.txt");
  // Docker 自身的非标记规则：备份与 del_all 均不得触碰
  fs.writeFileSync(base, "-A DOCKER-USER -j RETURN\n", "utf8");
  fs.writeFileSync(
    state,
    initialMarkRules.length ? `${initialMarkRules.join("\n")}\n` : "",
    "utf8"
  );
  fs.writeFileSync(counter, "0\n", "utf8");
  fs.writeFileSync(log, "", "utf8");
  const writeStub = (name: string, body: string) => {
    const target = path.join(bin, name);
    fs.writeFileSync(target, body, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(target, 0o755);
  };
  writeStub(
    "ip",
    "#!/usr/bin/env bash\necho '3: br-a1b2c3d4e5f6@if12: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500'\n"
  );
  writeStub("docker", "#!/usr/bin/env bash\necho '172.18.0.0/16'\n");
  writeStub("iptables", STUB_IPTABLES);
  return { dir, bin, state, base, counter, log };
}

function runEgressApply(stub: ReturnType<typeof setupEgressStub>, failAt = 0) {
  const bash = findBash();
  assert.ok(bash, "需要 bash 才能执行 deploy/egress-guard.sh");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    STUB_STATE: stub.state,
    STUB_BASE: stub.base,
    STUB_COUNTER: stub.counter,
    STUB_LOG: stub.log,
    STUB_FAIL_AT: failAt > 0 ? String(failAt) : "",
  };
  if (process.platform === "win32") {
    // Git Bash 使用 POSIX 形式且冒号分隔的 PATH；保留自带 coreutils 所在目录
    const toPosix = (p: string) =>
      `/${p
        .replace(/\\/g, "/")
        .replace(/^([A-Za-z]):/, "$1")
        .toLowerCase()}`;
    const usrBin = path.dirname(bash);
    const gitRoot = path.resolve(usrBin, "..", "..");
    env.PATH = [stub.bin, usrBin, path.join(gitRoot, "bin"), path.join(gitRoot, "cmd")]
      .map(toPosix)
      .join(":");
  } else {
    env.PATH = `${stub.bin}${path.delimiter}${process.env.PATH ?? ""}`;
  }
  return spawnSync(bash, [path.join(ROOT, "deploy/egress-guard.sh"), "apply"], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
}

const OLD_EGRESS_RULES = [
  '-A DOCKER-USER -i br-old1 -d 169.254.169.254/32 -m comment --comment "xbj-egress" -j DROP',
  '-A DOCKER-USER -i br-old1 -d 10.0.0.0/8 -m comment --comment "xbj-egress" -j DROP',
];

test("egress-guard apply：第 2 条 -A 失败时回放备份，规则集未变且不留半套出站闸门", () => {
  const stub = setupEgressStub(OLD_EGRESS_RULES);
  try {
    const res = runEgressApply(stub, 2);
    assert.notEqual(res.status, 0, "apply 必须如实失败");
    assert.match(res.stderr, /forced -A failure #2|egress-guard apply failed/);
    assert.doesNotMatch(res.stdout, /^APPLIED/m, "失败时不得宣称 APPLIED");
    assert.equal(
      fs.readFileSync(stub.state, "utf8"),
      `${OLD_EGRESS_RULES.join("\n")}\n`,
      "第 2 条 -A 失败后旧规则集必须按原顺序完整恢复，规则集未变"
    );
    assert.equal(
      fs.readFileSync(stub.base, "utf8"),
      "-A DOCKER-USER -j RETURN\n",
      "非标记规则不得被改动"
    );
    assert.match(
      fs.readFileSync(stub.log, "utf8"),
      /^-D DOCKER-USER /m,
      "失败时必须删除半套新规则并回放备份"
    );
  } finally {
    fs.rmSync(stub.dir, { recursive: true, force: true });
  }
});

test("egress-guard apply：成功时一次装齐 5 条期望规则并仅清理旧标记规则", () => {
  const stub = setupEgressStub(OLD_EGRESS_RULES);
  try {
    const res = runEgressApply(stub);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /^APPLIED bridge=br-a1b2c3d4e5f6 subnet=172\.18\.0\.0\/16$/m);
    const rules = fs.readFileSync(stub.state, "utf8").trim().split("\n");
    assert.equal(rules.length, 5, "应恰好保留 5 条期望规则，旧标记规则已清理");
    assert.equal(
      rules[0],
      '-A DOCKER-USER -i br-a1b2c3d4e5f6 -d 172.18.0.0/16 -m comment --comment "xbj-egress" -j RETURN'
    );
    assert.equal(
      rules[1],
      '-A DOCKER-USER -i br-a1b2c3d4e5f6 -d 169.254.169.254/32 -m comment --comment "xbj-egress" -j DROP'
    );
    assert.equal(
      fs.readFileSync(stub.base, "utf8"),
      "-A DOCKER-USER -j RETURN\n",
      "非标记规则不得被删除"
    );
  } finally {
    fs.rmSync(stub.dir, { recursive: true, force: true });
  }
});
