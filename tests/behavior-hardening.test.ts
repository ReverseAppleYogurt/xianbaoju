/**
 * 行为加固断言锚（docs/ci-suggestions.md #66，2026-12-31）。
 *
 * 既有测试只测 happy path，四处行为加固（backfill-price-flag 备份 0600 / dry-run readonly、
 * affiliate-backfill 写失败 exit 1、unsubscribe / subscribe-confirm 限流 429 不查库）
 * 被独立 Validator 变异删除后仍全绿。本文件经 tests/migrations-expiry.test.ts 末尾
 * side-effect import 挂载，零 package.json 改动。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, register } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realUrl = (rel: string) => pathToFileURL(path.join(ROOT, rel)).href;

// ---------------------------------------------------------------------------
// ① scripts/backfill-price-flag.mjs：umask(0o077) -> backup -> chmodSync(0o600)，
//    以及 dry-run readonly 打开主库；POSIX 下补真实备份文件 mode 0600 实测。
// ---------------------------------------------------------------------------
test("backfill-price-flag：umask 早于 backup/chmod 且 dry-run readonly，POSIX 实测 backup mode 0600", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts/backfill-price-flag.mjs"), "utf8");
  assert.match(
    src,
    /process\.umask\(0o077\);[\s\S]*?await reader\.backup\(backupPath\);/,
    "process.umask(0o077) 必须早于 await reader.backup(backupPath)"
  );
  assert.match(
    src,
    /await reader\.backup\(backupPath\);[\s\S]*?fs\.chmodSync\(backupPath,\s*0o600\);/,
    "backup 之后必须 fs.chmodSync(backupPath, 0o600)"
  );
  assert.match(
    src,
    /new Database\(dbPath,\s*\{\s*readonly:\s*!APPLY\b/,
    "主连接必须按 readonly: !APPLY 打开（dry-run 绝不写库）"
  );

  if (process.platform === "win32") return; // Windows 无 POSIX mode 语义，源码契约仍已断言
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-price-flag-mode-"));
  try {
    const dbPath = path.join(dir, "test.db");
    const outDir = path.join(dir, "out");
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE posts (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL, price REAL,
        price_flag TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO posts (id, title, price) VALUES (1, '测试高价商品 车', 12000);`
    );
    db.close();

    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(ROOT, "scripts/backfill-price-flag.mjs"),
        "--apply",
        "--limit",
        "50",
        "--out-dir",
        outDir,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" }
    );
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const report = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
    assert.ok(report.backupPath, "apply 报告必须含 backupPath");
    assert.equal(fs.statSync(report.backupPath).mode & 0o777, 0o600, "备份快照 mode 必须为 0600");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// ② scripts/affiliate-backfill.mjs：post_links 写失败 -> process.exitCode = 1。
//    通过 tests/support/affiliate-backfill-mock.mjs 替换转链函数，真实脚本与真实 SQLite 触发
//    器照常执行；对照无触发器与 dry-run 均为 status 0。
// ---------------------------------------------------------------------------
function makeAffiliateDb(dbPath: string, withTriggers: boolean) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published'
    );
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '直达链接',
      clicks INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO posts (id, title, content)
      VALUES (1, '写失败测试帖', 'https://u.jd.com/abc');
    INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
      VALUES (1, 'https://item.jd.com/111.html', 'https://item.jd.com/111.html', '直达链接', '');
  `);
  if (withTriggers) {
    db.exec(`
      CREATE TRIGGER fail_post_links_update BEFORE UPDATE ON post_links
      BEGIN SELECT RAISE(ABORT, 'SQLITE_BUSY'); END;
      CREATE TRIGGER fail_post_links_insert BEFORE INSERT ON post_links
      BEGIN SELECT RAISE(ABORT, 'SQLITE_BUSY'); END;
    `);
  }
  db.close();
}

test("affiliate-backfill：写失败 exit 1（触发器 RAISE ABORT SQLITE_BUSY），无触发器/dry-run exit 0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-writefail-"));
  try {
    const runner = path.join(ROOT, "tests/support/affiliate-backfill-mock.mjs");
    const results = [
      {
        rawUrl: "https://item.jd.com/111.html?utm_source=fresh",
        status: "converted",
        targetUrl: "https://item.jd.com/promoted-111.html",
        label: "去京东购买",
        provider: "jd",
      },
      {
        rawUrl: "https://item.jd.com/222.html",
        status: "converted",
        targetUrl: "https://item.jd.com/promoted-222.html",
        label: "去京东购买",
        provider: "jd",
      },
    ];
    const spawnScript = (dbPath: string, args: string[]) =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--experimental-test-module-mocks", runner, ...args],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DB_PATH: dbPath,
            MOCK_AFFILIATE_RESULTS: JSON.stringify(results),
          },
          encoding: "utf8",
        }
      );

    const failDb = path.join(dir, "fail.db");
    makeAffiliateDb(failDb, true);
    const failed = spawnScript(failDb, ["--apply", "--limit", "50"]);
    const failOut = `${failed.stdout ?? ""}${failed.stderr ?? ""}`;
    assert.equal(failed.status, 1, `写失败必须 exit 1（process.exitCode=1）：${failOut}`);
    assert.match(failOut, /写库失败/, "写失败输出必须含写失败诊断");
    assert.match(failOut, /SQLITE_BUSY/, "触发器 ABORT 的 SQLITE_BUSY 必须透出");
    assert.match(failOut, /写失败=2/, "UPDATE 与 INSERT 两条写失败都要计数");

    const dry = spawnScript(failDb, ["--limit", "50"]);
    assert.equal(dry.status, 0, `dry-run 不写库必须 exit 0：${dry.stderr || dry.stdout}`);
    assert.match(dry.stdout ?? "", /dry-run，未写库/);

    const okDb = path.join(dir, "ok.db");
    makeAffiliateDb(okDb, false);
    const ok = spawnScript(okDb, ["--apply", "--limit", "50"]);
    assert.equal(ok.status, 0, `无触发器正常写库必须 exit 0：${ok.stderr || ok.stdout}`);
    assert.match(ok.stdout ?? "", /写入=2 写失败=0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// ③ unsubscribe / subscribe-confirm 路由限流 429，且 stub 查库 0 次；
//    对照清桶返回 400 且 stub 查库 1 次。
// ---------------------------------------------------------------------------
type RLBucket = { hits: number[]; windowMs: number };
const g = globalThis as {
  __zhxbRl?: Map<string, RLBucket>;
  __behaviorSubCalls?: number;
};
const savedRl = g.__zhxbRl;
after(() => {
  if (savedRl === undefined) delete g.__zhxbRl;
  else g.__zhxbRl = savedRl;
  delete g.__behaviorSubCalls;
});

test("unsubscribe GET/POST 与 subscribe-confirm GET 限流桶打满返回 429 且不查库，清桶返回 400 且查库 1 次", async () => {
  register("./support/loader.mjs", import.meta.url);
  const reqStub = 'export const clientIp = async () => "127.0.0.1";';
  const emailStub = `
    const lookup = () => {
      globalThis.__behaviorSubCalls = (globalThis.__behaviorSubCalls ?? 0) + 1;
      return false;
    };
    export const tokenExists = async () => lookup();
    export const unsubscribeByToken = async () => lookup();
    export const confirmByToken = async () => lookup();
  `;
  // --experimental-strip-types 会按 tsconfig paths 把 "@/lib/*" 预解析成真实文件 URL，
  // 因此别名与真实 URL 两种形态都要映射，保证 npm test（带该 flag）与裸 node --test 一致。
  const reqUrl = realUrl("src/lib/req.ts");
  const emailUrl = realUrl("src/lib/email-subscribers.ts");
  const loaderSource = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "next/server") return nextResolve("next/server.js", context);
      if (specifier === "@/lib/ratelimit") {
        return nextResolve(${JSON.stringify(realUrl("src/lib/ratelimit.ts"))}, context);
      }
      if (specifier === "@/lib/req" || specifier === ${JSON.stringify(reqUrl)}) {
        return {
          url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(reqStub)}),
          format: "module",
          shortCircuit: true,
        };
      }
      if (specifier === "@/lib/email-subscribers" || specifier === ${JSON.stringify(emailUrl)}) {
        return {
          url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(emailStub)}),
          format: "module",
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

  const unsub = (await import(realUrl("src/app/api/unsubscribe/route.ts"))) as {
    GET: (req: unknown) => Promise<Response>;
    POST: (req: unknown) => Promise<Response>;
  };
  const confirm = (await import(realUrl("src/app/api/subscribe/confirm/route.ts"))) as {
    GET: (req: unknown) => Promise<Response>;
  };
  const { NextRequest } = await import("next/server.js");

  const cases = [
    {
      label: "unsubscribe GET",
      key: "unsubscribe:127.0.0.1",
      call: () =>
        unsub.GET(new NextRequest("http://127.0.0.1:3000/api/unsubscribe?t=invalid-token")),
    },
    {
      label: "unsubscribe POST",
      key: "unsubscribe-post:127.0.0.1",
      call: () =>
        unsub.POST(
          new NextRequest("http://127.0.0.1:3000/api/unsubscribe?t=invalid-token", {
            method: "POST",
          })
        ),
    },
    {
      label: "subscribe/confirm GET",
      key: "subscribe-confirm:127.0.0.1",
      call: () =>
        confirm.GET(new NextRequest("http://127.0.0.1:3000/api/subscribe/confirm?t=invalid-token")),
    },
  ];

  for (const item of cases) {
    g.__zhxbRl ??= new Map();
    g.__zhxbRl.set(item.key, {
      hits: Array.from({ length: 20 }, () => Date.now()),
      windowMs: 60_000,
    });
    g.__behaviorSubCalls = 0;
    const limited = await item.call();
    assert.equal(limited.status, 429, `${item.label} 限流桶打满必须返回 429`);
    assert.match(await limited.text(), /请求过于频繁/, `${item.label} 429 页面文案`);
    assert.equal(g.__behaviorSubCalls, 0, `${item.label} 429 时 stub 不得查库`);

    g.__zhxbRl.delete(item.key);
    g.__behaviorSubCalls = 0;
    const control = await item.call();
    assert.equal(control.status, 400, `${item.label} 清桶后应进入无效 token 分支返回 400`);
    assert.equal(g.__behaviorSubCalls, 1, `${item.label} 清桶后 stub 查库恰好 1 次`);
  }
});

// ---------------------------------------------------------------------------
// ④ deploy/setup-server.sh：cron 安装模板与线上 /etc/cron.d/ 对齐（BUG 经验录 174 章 / #69④）。
//    纯静态文本契约（CI Linux 与本地 Windows 通用，不依赖本机 bash）：
//    - 主 cron.d 追加 backfillDetail / scheduled-deploy / validity-score，且 heredoc 为未引号 <<EOF，
//      运行时变量必须以转义形态出现在源码，避免安装期被求值成空串；
//    - prune-noimage 保持注释停用，活跃行正则匹配不到；
//    - stats / digest / geoip 三个独立 cron.d 块与精确调度行、CRON_TZ 口径、日志 touch+chmod 600。
// ---------------------------------------------------------------------------
test("setup-server.sh：主 cron 补齐线上三条活跃任务、prune-noimage 保持停用、stats/digest/geoip 独立块与日志权限", () => {
  const setup = fs.readFileSync(path.join(ROOT, "deploy/setup-server.sh"), "utf8");
  const EOL = "\\r?\\n";

  // --- 主 /etc/cron.d/xianbaoju 块（未引号 <<EOF，安装期展开 $APP_DIR） ---
  const mainBlock = setup.match(
    new RegExp(
      `cat > /etc/cron\\.d/xianbaoju <<EOF${EOL}([\\s\\S]*?)${EOL}EOF${EOL}chmod 644 /etc/cron\\.d/xianbaoju`
    )
  )?.[1];
  assert.ok(mainBlock, "必须存在 cat > /etc/cron.d/xianbaoju <<EOF ... EOF + chmod 644 块");
  const mainLines = mainBlock.split(/\r?\n/);

  const backfillLine = mainLines.find((l) => l.startsWith("30 4 * * * root TOK="));
  assert.ok(backfillLine, "主 cron 必须含 04:30 backfillDetail 行");
  assert.equal(
    backfillLine,
    String.raw`30 4 * * * root TOK=\$(grep -m1 '^WORKER_TOKEN=' $APP_DIR/.env.local | cut -d= -f2- | tr -d '"'); [ -n "\$TOK" ] && curl -s -m 280 -X POST http://127.0.0.1:3000/api/worker/run -H "x-worker-token: \$TOK" -H 'content-type: application/json' -d '{"backfillDetail":50}' >/dev/null 2>&1`,
    "backfillDetail 行必须精确：TOK=\\$(grep ...) 与 \\$TOK 为转义形态（运行时求值），$APP_DIR 安装期展开"
  );
  assert.doesNotMatch(
    mainBlock,
    /(?<!\\)TOK=\$\(grep/,
    "源码不得出现未转义 TOK=$(grep：未引号 heredoc 会在 setup 安装期就把 TOK 求值成空串"
  );
  assert.doesNotMatch(mainBlock, /(?<!\\)\$TOK/, "源码中运行时 $TOK 必须写成 \\$TOK");

  assert.ok(
    mainLines.includes(
      "0 5 * * * root $APP_DIR/deploy/scheduled-deploy.sh >> /var/log/xianbaoju-scheduled-deploy.log 2>&1"
    ),
    "主 cron 必须含 05:00 scheduled-deploy.sh 精确行"
  );
  assert.ok(
    mainLines.includes(
      "30 5 * * * root $APP_DIR/deploy/validity-score-cron.sh >> /var/log/xianbaoju-validity.log 2>&1"
    ),
    "主 cron 必须含 05:30 validity-score-cron.sh 精确行"
  );

  // prune-noimage：只允许注释停用形态，活跃行正则（不区分是否带 root/APP_DIR 等变体）必须匹配不到
  assert.ok(
    mainLines.includes("# P0-STOP-20261211（主动停用，勿启用）：0 4 prune-noimage"),
    "必须保留 P0-STOP-20261211 停用注释行"
  );
  assert.ok(
    mainLines.includes(
      "# 0 4 * * * root $APP_DIR/deploy/prune-noimage-cron.sh >> /var/log/xianbaoju-prune.log 2>&1"
    ),
    "prune-noimage 必须保持注释停用行"
  );
  const activeLines = mainLines.filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
  assert.equal(
    activeLines.some((l) => /\b0 4 \* \* \*\s+.*prune-noimage-cron\.sh/.test(l)),
    false,
    "prune-noimage 绝不能是主 cron 的活跃行"
  );
  assert.doesNotMatch(
    setup,
    /^\s*0 4 \* \* \*\s+root\s+\S*prune-noimage-cron\.sh/m,
    "setup-server.sh 任何位置都不得存在 prune-noimage 活跃调度行"
  );

  // --- 三个独立 cron.d 块：沿用 CRON_TZ=Asia/Shanghai 范式（geoip 按线上原文无 CRON_TZ，UTC） ---
  const expectBlock = (name: string, schedule: string, log: string, withTz: boolean) => {
    const scheduleRe = schedule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `cat > /etc/cron\\.d/${name} <<EOF_CRON${EOL}` +
        `SHELL=/bin/bash${EOL}` +
        `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${EOL}` +
        (withTz ? `CRON_TZ=Asia/Shanghai${EOL}` : "") +
        `${scheduleRe}${EOL}` +
        `EOF_CRON${EOL}` +
        `chmod 644 /etc/cron\\.d/${name}`
    );
    assert.match(
      setup,
      re,
      `/etc/cron.d/${name} 必须存在且精确匹配调度行 ${schedule}（withTz=${withTz}）`
    );
    assert.ok(setup.includes(log), `日志 ${log} 必须出现在安装模板`);
  };

  expectBlock(
    "xianbaoju-stats",
    String.raw`10 3 * * * root $APP_DIR/deploy/stats-cron.sh >> /var/log/xianbaoju-stats.log 2>&1`,
    "/var/log/xianbaoju-stats.log",
    true
  );
  expectBlock(
    "xianbaoju-digest",
    String.raw`0 8 * * * root $APP_DIR/deploy/digest-cron.sh >> /var/log/xianbaoju-digest.log 2>&1`,
    "/var/log/xianbaoju-digest.log",
    true
  );
  expectBlock(
    "xianbaoju-geoip",
    String.raw`0 4 1 * * root /usr/local/sbin/xianbaoju-geoip-update.sh >> /var/log/nginx/xianbaoju-geoip-update.log 2>&1`,
    "/var/log/nginx/xianbaoju-geoip-update.log",
    false
  );

  // --- stats / digest 日志先建 0600 文件（沿用现有 touch + chmod 600 范式） ---
  for (const name of ["stats", "digest"]) {
    const logPath = `/var/log/xianbaoju-${name}.log`;
    assert.match(
      setup,
      new RegExp(
        `touch ${logPath.replace(/\./g, "\\.")}${EOL}chmod 600 ${logPath.replace(/\./g, "\\.")}`
      ),
      `${logPath} 必须紧跟 touch -> chmod 600`
    );
  }
});
