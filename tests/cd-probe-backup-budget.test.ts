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
import path from "node:path";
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
