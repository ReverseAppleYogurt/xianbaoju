/**
 * 备份恢复演练（只读）回归：正常备份可恢复，损坏备份必须判红。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const root = process.cwd();
const script = path.join(root, "scripts/backup-drill.mjs");
const TMP_DIR = path.join(os.tmpdir(), `zhxb-backup-drill-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const BACKUP_DIR = path.join(TMP_DIR, "backups");
let db: DbModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  await db.run(
    `INSERT INTO users (email,nickname,role,password_hash,created_at) VALUES (?,?,?,?,?)`,
    ["drill@example.com", "drill", "user", "hash", "2026-11-26 00:00:00"]
  );
  const channel = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id LIMIT 1");
  await db.run(
    `INSERT INTO posts (channel_id,title,content,status,published_at,created_at) VALUES (?,?,?,'published',?,?)`,
    [Number(channel?.id ?? 1), "drill post", "body", "2026-11-26 00:00:00", "2026-11-26 00:00:00"]
  );
  await db.closeStore();

  const source = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  try {
    await source.backup(path.join(BACKUP_DIR, "zhxb-2026-11-26_00-00-00.db"));
  } finally {
    source.close();
  }
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const run = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: {
      ...process.env,
      DB_PATH: DB_FILE,
      BACKUP_DIR,
      ...env,
    },
    encoding: "utf8",
  });
  const lines = result.stdout.trim().split(/\r?\n/);
  const report = JSON.parse(lines[lines.length - 1] ?? "{}") as {
    ok: boolean;
    errors: string[];
    warnings: string[];
    backupPath: string;
    backupBytes: number;
    reportPath: string;
    integrity: string;
    restoredIntegrity: string;
    sourceCounts: Record<string, number>;
    backupCounts: Record<string, number>;
  };
  return { status: result.status, report };
};

test("备份演练：正常备份 integrity ok，复制后仍可打开，报告落盘", () => {
  const outDir = path.join(TMP_DIR, "artifacts-ok");
  const { status, report } = run([`--out-dir=${outDir}`]);
  assert.equal(status, 0, report.errors?.join("; "));
  assert.equal(report.ok, true);
  assert.equal(report.integrity, "ok");
  assert.equal(report.restoredIntegrity, "ok");
  assert.ok(report.sourceCounts.posts >= 1);
  assert.equal(report.sourceCounts.posts, report.backupCounts.posts);
  assert.ok(fs.existsSync(report.reportPath));
});

test("备份演练：损坏/空备份必须判红且给可读原因", () => {
  const outDir = path.join(TMP_DIR, "artifacts-bad");
  const bad = path.join(TMP_DIR, "bad.db");
  fs.writeFileSync(bad, "not a sqlite database");
  const { status, report } = run([`--backup=${bad}`, `--out-dir=${outDir}`]);
  assert.notEqual(status, 0);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /integrity|not a database|file is not a database/i.test(e)));
  assert.ok(fs.existsSync(report.reportPath));
});

// #45：pickBackup 由「文件名倒序」改为「mtime 最新 + 合法命名过滤」。
// 用独立目录做负测，避免污染 before 建的主备份。
function drillDirCase(name: string) {
  const dir = path.join(TMP_DIR, `case-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, out: path.join(dir, "artifacts") };
}

test("备份选择：旧 pre-fix 快照 mtime 更新也不得被选中（#45 负测）", () => {
  const { dir, out } = drillDirCase("prefix-trap");
  const good = path.join(dir, "zhxb-2026-12-01_14-04-27.db");
  const stale = path.join(dir, "zhxb-pre-fix-651.db");
  fs.copyFileSync(DB_FILE, good);
  fs.copyFileSync(DB_FILE, stale);
  // 旧快照 mtime 故意设成比正常备份更新，验证不再靠文件名倒序误选
  const now = Date.now();
  fs.utimesSync(good, (now - 86400000) / 1000, (now - 86400000) / 1000);
  fs.utimesSync(stale, now / 1000, now / 1000);

  const { status, report } = run([`--out-dir=${out}`], { BACKUP_DIR: dir });
  assert.equal(status, 0, report.errors?.join("; "));
  assert.equal(report.ok, true);
  assert.equal(report.backupPath, good, "必须选合法命名的备份，而非 mtime 更新的 pre-fix 快照");
});

test("备份选择：合法备份按 mtime 取最新，而非文件名倒序（#45 负测）", () => {
  const { dir, out } = drillDirCase("mtime-order");
  const older = path.join(dir, "zhxb-2026-12-02_00-00-00.db");
  const newer = path.join(dir, "zhxb-2026-12-01_00-00-00.db");
  fs.copyFileSync(DB_FILE, older);
  fs.copyFileSync(DB_FILE, newer);
  // 名字里 12-02 的反而更旧（mtime），名字 12-01 的更新
  const now = Date.now();
  fs.utimesSync(older, (now - 86400000) / 1000, (now - 86400000) / 1000);
  fs.utimesSync(newer, now / 1000, now / 1000);

  const { status, report } = run([`--out-dir=${out}`], { BACKUP_DIR: dir });
  assert.equal(status, 0, report.errors?.join("; "));
  assert.equal(report.backupPath, newer, "必须按 mtime 选最新，而非文件名倒序");
});

test("备份选择：显式 --backup 覆盖自动选择并打印审计（#45 负测）", () => {
  const { dir, out } = drillDirCase("explicit-override");
  const auto = path.join(dir, "zhxb-2026-12-01_00-00-00.db");
  const explicit = path.join(dir, "zhxb-2026-11-30_00-00-00.db");
  fs.copyFileSync(DB_FILE, auto);
  fs.copyFileSync(DB_FILE, explicit);

  const { status, report } = run([`--backup=${explicit}`, `--out-dir=${out}`], { BACKUP_DIR: dir });
  assert.equal(status, 0, report.errors?.join("; "));
  assert.equal(report.backupPath, explicit, "显式 --backup 必须覆盖自动选择");
  assert.ok(report.backupBytes > 0);
});

// 备份目标文件必须从创建起就是 0600：在线备份完成前是复制窗口，此期间若为 0644，
// deploy/verify-deployment.sh 的「backup files not world/group readable」会判 FAIL。
test("备份脚本：umask(0o077) 早于 handle.backup，保留 chmodSync 兜底", () => {
  const src = fs.readFileSync(path.join(root, "scripts/backup.mjs"), "utf8");
  const umaskAt = src.search(/process\.umask\(\s*0o077\s*\)/);
  const backupAt = src.indexOf("handle.backup(dest)");
  const chmodAt = src.indexOf("fs.chmodSync(dest, 0o600)");
  assert.ok(umaskAt >= 0, "backup.mjs 必须在创建备份文件前设置 process.umask(0o077)");
  assert.ok(backupAt > umaskAt, "process.umask(0o077) 必须早于 handle.backup(dest)");
  assert.ok(chmodAt > backupAt, "保留 fs.chmodSync(dest, 0o600) 作为完成后的兜底");
});

test("备份脚本：实际执行生成 zhxb-*.db 备份", () => {
  const dir = path.join(TMP_DIR, `backup-make-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(root, "scripts/backup.mjs")], {
    cwd: root,
    env: { ...process.env, DB_PATH: DB_FILE, BACKUP_DIR: dir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const made = fs
    .readdirSync(dir)
    .filter((f) => /^zhxb-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/.test(f));
  assert.equal(made.length, 1, "应生成一份 zhxb-<时间戳>.db 备份");
  assert.ok(fs.statSync(path.join(dir, made[0])).size > 0, "备份文件不应为空");
  if (process.platform !== "win32") {
    assert.equal(
      fs.statSync(path.join(dir, made[0])).mode & 0o777,
      0o600,
      "备份文件权限必须是 0600"
    );
  }
});

test("备份脚本：已存在的备份目录会被显式收紧为 0700", () => {
  const dir = path.join(TMP_DIR, `backup-dir-mode-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o755);
  const result = spawnSync(process.execPath, [path.join(root, "scripts/backup.mjs")], {
    cwd: root,
    env: { ...process.env, DB_PATH: DB_FILE, BACKUP_DIR: dir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "已存在的备份目录也必须收紧为 0700");
  }
});

test("备份脚本：BACKUP_COMPRESS=1 产出 0600 的 .db.gz，解压后可被 better-sqlite3 打开且 integrity ok", () => {
  const dir = path.join(TMP_DIR, `backup-gzip-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(root, "scripts/backup.mjs")], {
    cwd: root,
    env: { ...process.env, DB_PATH: DB_FILE, BACKUP_DIR: dir, BACKUP_COMPRESS: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const entries = fs.readdirSync(dir);
  const gz = entries.filter((f) => /^zhxb-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db\.gz$/.test(f));
  const plain = entries.filter((f) => /^zhxb-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/.test(f));
  assert.equal(gz.length, 1, "压缩模式应恰好生成一份 .db.gz");
  assert.equal(plain.length, 0, "压缩模式不得残留未压缩 .db");
  assert.equal(entries.length, 1, "不得留下 .gz.tmp 等临时文件");
  const gzPath = path.join(dir, gz[0]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(gzPath).mode & 0o777, 0o600, "压缩备份权限必须是 0600");
  }
  const zlib = require("node:zlib") as typeof import("node:zlib");
  const restored = path.join(TMP_DIR, `restored-${Date.now()}.db`);
  fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(gzPath)));
  const opened = new Database(restored, { readonly: true, fileMustExist: true });
  try {
    const check = opened.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(check.integrity_check, "ok");
    const row = opened.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    assert.ok(row.n >= 1, "解压后的备份应保留原始用户数据");
  } finally {
    opened.close();
    fs.rmSync(restored, { force: true });
  }
});

test("备份脚本：轮转统一纳管 .db 与 .db.gz，保留最近 7 份且不动用户删除回滚备份", () => {
  const dir = path.join(TMP_DIR, `backup-rotate-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 9; i += 1) {
    const suffix = i === 9 || i % 2 === 0 ? ".db.gz" : ".db";
    const name = `zhxb-2026-01-${String(i).padStart(2, "0")}_00-00-00${suffix}`;
    fs.writeFileSync(path.join(dir, name), Buffer.from(`stub-${i}`));
  }
  const rollback = "zhxb-user-delete-42-1760000000000.db";
  fs.writeFileSync(path.join(dir, rollback), Buffer.from("rollback"));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DB_PATH: DB_FILE,
    BACKUP_DIR: dir,
  };
  delete env.BACKUP_COMPRESS;
  const result = spawnSync(process.execPath, [path.join(root, "scripts/backup.mjs")], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const entries = fs.readdirSync(dir);
  const backups = entries.filter((f) => /^zhxb-\d{4}-\d{2}-\d{2}(?:[_-].*)?\.db(?:\.gz)?$/.test(f));
  assert.equal(backups.length, 7, "9 份历史 + 1 份新备份，轮转后应保留 7 份");
  assert.ok(entries.includes(rollback), "zhxb-user-delete-* 回滚备份不得被轮转删除");
  assert.ok(backups.includes("zhxb-2026-01-09_00-00-00.db.gz"), "最新的 .gz 备份不得被误删");
  assert.ok(!backups.includes("zhxb-2026-01-01_00-00-00.db"), "最旧的 .db 应被轮转删除");
  assert.ok(!backups.includes("zhxb-2026-01-02_00-00-00.db.gz"), "历史手工 .gz 也应纳入轮转");
  assert.ok(
    backups.some((f) => f.endsWith(".db.gz")),
    "保留的 7 份中应包含 .gz"
  );
});

test("备份脚本：压缩与轮转静态断言（BACKUP_NAME / BACKUP_COMPRESS / compose / verify）", () => {
  const backupSrc = fs.readFileSync(path.join(root, "scripts/backup.mjs"), "utf8");
  const composeSrc = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  const verifySrc = fs.readFileSync(path.join(root, "deploy/verify-deployment.sh"), "utf8");
  const nameLine = backupSrc.split(/\r?\n/).find((l) => l.startsWith("const BACKUP_NAME = ")) ?? "";
  assert.match(nameLine, /\^zhxb-\\d\{4\}-\\d\{2\}-\\d\{2\}/, "BACKUP_NAME 前缀须保持不变");
  assert.ok(nameLine.includes("(?:\\.gz)?"), "BACKUP_NAME 尾部须同时接受 .db 与 .db.gz");
  assert.match(
    backupSrc,
    /process\.env\.BACKUP_COMPRESS === "1"/,
    "压缩须由 BACKUP_COMPRESS=1 opt-in"
  );
  assert.match(backupSrc, /from "node:zlib"/, "压缩须使用 Node 内置 node:zlib");
  assert.ok(!/\b(?:spawnSync|execSync|child_process)\b/.test(backupSrc), "不得调用外部 gzip 命令");
  assert.match(
    composeSrc,
    /BACKUP_COMPRESS: \$\{BACKUP_COMPRESS:-1\}/,
    "sidecar 默认开启压缩且可显式关闭"
  );
  assert.match(composeSrc, /zhxb-\*\.db\.gz/, "compose healthcheck 须覆盖 .db.gz");
  assert.match(composeSrc, /-mmin -1560/, "compose healthcheck 的 1560 分钟窗口须保持不变");
  assert.match(verifySrc, /zhxb-\*\.db\*/, "verify-deployment.sh 须覆盖 .db.gz 权限检查");
});

// b28-c6-backup-log：压缩模式日志须指向实际产物 .db.gz，而不是已删除的 .db
test("备份脚本：BACKUP_COMPRESS=1 日志打印 .gz 产物路径而非已删除的 .db", () => {
  const dir = path.join(TMP_DIR, `backup-gzip-log-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(root, "scripts/backup.mjs")], {
    cwd: root,
    env: { ...process.env, DB_PATH: DB_FILE, BACKUP_DIR: dir, BACKUP_COMPRESS: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const entries = fs.readdirSync(dir);
  assert.equal(entries.length, 1, "压缩模式应仅有一份 .db.gz 产物");
  assert.match(entries[0], /^zhxb-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db\.gz$/);

  const line = result.stdout.split(/\r?\n/).find((l) => l.includes("[backup] 已备份到"));
  assert.ok(line, "必须打印备份产物路径");
  const match = line.match(/^\[backup\] 已备份到 (.+)（保留最近 7 份）$/);
  assert.ok(match, `日志格式异常: ${line}`);
  const logged = match[1];
  assert.equal(logged, path.join(dir, entries[0]), "日志须指向实际存在的 .db.gz 产物");
  assert.ok(fs.existsSync(logged));
  // 剥掉合法的 .db.gz 后，stdout 不应再出现已删除的 .db 路径
  assert.ok(
    !result.stdout.replace(/\.db\.gz/g, "").includes(logged.slice(0, -3)),
    "压缩模式不得打印已删除的 .db 路径"
  );
});

// b28-c6-backup-log：混排 .db/.db.gz 时有意跳过跨格式体积启发式，但须有可观测审计输出
test("备份演练：混排 .db/.db.gz 跳过体积启发式并打印可观测审计", () => {
  const { dir, out } = drillDirCase("mixed-formats");
  const plain = path.join(dir, "zhxb-2026-12-01_00-00-00.db");
  const gz = path.join(dir, "zhxb-2026-12-02_00-00-00.db.gz");
  fs.copyFileSync(DB_FILE, plain);
  const zlib = require("node:zlib") as typeof import("node:zlib");
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(DB_FILE)));
  assert.ok(
    fs.statSync(gz).size * 1.5 < fs.statSync(plain).size,
    "需保证压缩备份显著小于未压缩备份，以证伪跨格式体积误报"
  );
  const now = Date.now();
  fs.utimesSync(plain, (now - 86400000) / 1000, (now - 86400000) / 1000);
  fs.utimesSync(gz, now / 1000, now / 1000);

  const result = spawnSync(process.execPath, [script, `--out-dir=${out}`], {
    cwd: root,
    env: { ...process.env, DB_PATH: DB_FILE, BACKUP_DIR: dir },
    encoding: "utf8",
  });
  const lines = result.stdout.trim().split(/\r?\n/);
  const report = JSON.parse(lines[lines.length - 1] ?? "{}") as {
    ok: boolean;
    errors: string[];
    warnings: string[];
    backupPath: string;
  };
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(report.ok, true, report.errors?.join("; "));
  assert.equal(report.backupPath, gz, "应选中 mtime 最新的压缩备份");
  assert.deepEqual(report.warnings, [], "混排时不得做跨格式字节比较产生体积误报");
  assert.match(
    result.stderr,
    /\[backup-drill\] WARN_SIZE_SKIP mixed \.db\/\.db\.gz; size heuristic skipped/,
    "跳过体积启发式须有可观测审计输出"
  );
});

// 清理过期活动的 reader.backup() 同样会生成含用户邮箱的整库快照（BUG经验录 126）：
// umask 必须在创建快照前收紧，chmodSync 保留作完成后的兜底。
test("auto-prune-activities：umask(0o077) 早于 reader.backup 且保留 chmodSync 兜底", () => {
  const src = fs.readFileSync(path.join(root, "scripts/auto-prune-activities.mjs"), "utf8");
  const umaskAt = src.search(/process\.umask\(\s*0o077\s*\)/);
  const backupAt = src.indexOf("reader.backup(backup)");
  const chmodAt = src.indexOf("fs.chmodSync(backup, 0o600)");
  assert.ok(umaskAt >= 0, "auto-prune-activities.mjs 必须在创建快照前设置 process.umask(0o077)");
  assert.ok(backupAt > umaskAt, "process.umask(0o077) 必须早于 reader.backup(backup)");
  assert.ok(chmodAt > backupAt, "保留 fs.chmodSync(backup, 0o600) 作为完成后的兜底");
});

test("auto-prune-activities：--apply 生成的 .bak-activities-auto-* 整库快照权限为 600", () => {
  const dir = path.join(TMP_DIR, `auto-prune-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, "activities.db");
  const sqlite = new Database(dbFile);
  try {
    sqlite.exec(
      "CREATE TABLE activities (id INTEGER PRIMARY KEY, key TEXT, title TEXT, platform TEXT, end_at TEXT)"
    );
    sqlite
      .prepare("INSERT INTO activities (key,title,platform,end_at) VALUES (?,?,?,?)")
      .run("expired-key", "expired activity", "jd", "2020-01-01 00:00:00");
  } finally {
    sqlite.close();
  }

  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts/auto-prune-activities.mjs"), "--apply"],
    {
      cwd: dir,
      env: { ...process.env, DB_PATH: dbFile },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout.trim()) as {
    backup: string;
    deleted: number;
  };
  assert.match(report.backup, /\.bak-activities-auto-\d+$/, "应生成活动清理整库快照");
  assert.equal(report.deleted, 1, "过期活动应被物理删除");
  if (process.platform !== "win32") {
    assert.equal(
      fs.statSync(report.backup).mode & 0o777,
      0o600,
      "整库快照权限必须是 0600，umask 022 下的 0644 会泄漏用户邮箱"
    );
  }
});

// #71：opt-in 快照压缩（默认仍为未压缩 .db，上面既有断言一字不改）。
test("auto-prune-activities：COMPRESS=1 产出 0600 的 .bak-activities-auto-*.gz 且解压后 integrity ok", () => {
  const dir = path.join(TMP_DIR, `auto-prune-gzip-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, "activities.db");
  const sqlite = new Database(dbFile);
  try {
    sqlite.exec(
      "CREATE TABLE activities (id INTEGER PRIMARY KEY, key TEXT, title TEXT, platform TEXT, end_at TEXT)"
    );
    sqlite
      .prepare("INSERT INTO activities (key,title,platform,end_at) VALUES (?,?,?,?)")
      .run("expired-gzip", "expired activity", "jd", "2020-01-01 00:00:00");
  } finally {
    sqlite.close();
  }

  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts/auto-prune-activities.mjs"), "--apply"],
    {
      cwd: dir,
      env: {
        ...process.env,
        DB_PATH: dbFile,
        ACTIVITIES_PRUNE_BACKUP_COMPRESS: "1",
        ACTIVITIES_PRUNE_BACKUP_KEEP: "3",
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout.trim()) as {
    backup: string;
    deleted: number;
    backupCompress: boolean;
    backupKeepCount: number;
  };
  assert.equal(report.backupCompress, true);
  assert.equal(report.backupKeepCount, 3);
  assert.match(report.backup, /\.bak-activities-auto-\d+\.gz$/, "压缩模式产物应为 .gz");
  assert.equal(report.deleted, 1);
  const entries = fs.readdirSync(dir).filter((f) => f.includes(".bak-activities-auto-"));
  assert.equal(entries.length, 1, "压缩模式应仅留一份 .gz，不残留 .db 或 .gz.tmp");
  assert.equal(entries[0], path.basename(report.backup));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(report.backup).mode & 0o777, 0o600, "压缩快照也必须是 0600");
  }
  const zlib = require("node:zlib") as typeof import("node:zlib");
  const restored = path.join(dir, "restored.db");
  fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(report.backup)));
  const opened = new Database(restored, { readonly: true, fileMustExist: true });
  try {
    const check = opened.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(check.integrity_check, "ok");
    const row = opened.prepare("SELECT COUNT(*) AS n FROM activities").get() as { n: number };
    assert.equal(row.n, 1, "快照在删除前创建，应保留被删活动以便回滚");
  } finally {
    opened.close();
  }
});

// #71：份数封顶同时覆盖 .db/.gz 混合历史，且默认 TTL 也能清掉过期 .gz。
test("auto-prune-activities：KEEP=N 按份数封顶并覆盖 .db/.gz 混合，默认 TTL 清理过期 .gz", () => {
  const dir = path.join(TMP_DIR, `auto-prune-keep-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, "activities.db");
  const sqlite = new Database(dbFile);
  try {
    sqlite.exec(
      "CREATE TABLE activities (id INTEGER PRIMARY KEY, key TEXT, title TEXT, platform TEXT, end_at TEXT)"
    );
    sqlite
      .prepare("INSERT INTO activities (key,title,platform,end_at) VALUES (?,?,?,?)")
      .run("expired-keep", "expired activity", "jd", "2020-01-01 00:00:00");
  } finally {
    sqlite.close();
  }

  const prefix = "activities.db.bak-activities-auto-";
  const now = Date.now();
  for (let i = 1; i <= 4; i += 1) {
    const name = `${prefix}${1700000000000 + i}${i % 2 === 0 ? ".gz" : ""}`;
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.from(`stub-${i}`));
    const at = (now - i * 86_400_000) / 1000;
    fs.utimesSync(p, at, at);
  }
  const tmpName = `${prefix}1799999999999.gz.tmp`;
  fs.writeFileSync(path.join(dir, tmpName), Buffer.from("partial"));

  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, [path.join(root, "scripts/auto-prune-activities.mjs"), "--apply"], {
      cwd: dir,
      env: { ...process.env, DB_PATH: dbFile, ...env },
      encoding: "utf8",
    });
  const capped = run({ ACTIVITIES_PRUNE_BACKUP_KEEP: "2" });
  assert.equal(capped.status, 0, capped.stderr || capped.stdout);
  const cappedReport = JSON.parse(capped.stdout.trim()) as { oldBackupsRemoved: number };
  assert.equal(cappedReport.oldBackupsRemoved, 3, "4 旧 + 1 新，保留最近 2 份应清掉 3 份");
  const afterCap = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && !f.endsWith(".tmp"));
  assert.equal(afterCap.length, 2, "份数上限须同时覆盖 .db 与 .gz");
  assert.ok(fs.existsSync(path.join(dir, tmpName)), ".gz.tmp 中间态不计入备份份数");

  // 默认 TTL（7 天）：把保留的最新一份改成 8 天前，补一条到期活动后确认 .gz 也被 TTL 清理。
  for (const name of afterCap) {
    const at = (now - 8 * 86_400_000) / 1000;
    fs.utimesSync(path.join(dir, name), at, at);
  }
  const reopen = new Database(dbFile);
  try {
    reopen
      .prepare("INSERT INTO activities (key,title,platform,end_at) VALUES (?,?,?,?)")
      .run("expired-ttl", "expired activity", "jd", "2020-01-01 00:00:00");
  } finally {
    reopen.close();
  }
  const ttl = run({});
  assert.equal(ttl.status, 0, ttl.stderr || ttl.stdout);
  const ttlReport = JSON.parse(ttl.stdout.trim()) as { oldBackupsRemoved: number };
  assert.equal(ttlReport.oldBackupsRemoved, 2, "默认 7 天 TTL 应清理两份过期快照（含 .gz）");
  const afterTtl = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && !f.endsWith(".tmp"));
  assert.equal(afterTtl.length, 1, "默认 7 天 TTL 应清理过期 .gz 并保留本次新快照");
  assert.match(afterTtl[0], /\.bak-activities-auto-\d+$/);
});

// 人工待办 P3：HTTPS 已上线，四份 digest cron 默认站点基座必须一致为 https。
test("digest cron：四份调度脚本默认 SITE_URL 均为 https://xianbaoju.com", () => {
  const scripts = [
    "deploy/digest-cron.sh",
    "deploy/discount-digest-cron.sh",
    "deploy/low-price-digest-cron.sh",
    "deploy/official-top-digest-cron.sh",
  ];
  for (const rel of scripts) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(
      src,
      /SITE_URL="\$\{[A-Z0-9_]+:-https:\/\/xianbaoju\.com\}"/,
      `${rel} 默认 SITE_URL 必须是 https`
    );
    assert.ok(!src.includes(":-http://xianbaoju.com"), `${rel} 不得残留 http 默认基座`);
  }
});
