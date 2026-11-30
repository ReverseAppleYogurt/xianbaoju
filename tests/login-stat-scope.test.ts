/**
 * 访客登录口径回归：站点登录/注册写 login 事件，后台登录不写；
 * 即便未来有人误把后台登录写进 stat_events，画像查询也必须排除 /admin/login。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type StatModule = typeof import("../src/lib/stat.ts");
type StatRecord = import("../src/lib/stat.ts").StatRecord;

const TMP_DIR = path.join(os.tmpdir(), `zhxb-login-scope-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let stat: StatModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ["DB_PATH", "SEED_DEMO", "STAT_VISITOR_SALT", "TZ_OFFSET"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  process.env.STAT_VISITOR_SALT = "test-login-scope-salt";
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  stat = await import("../src/lib/stat.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test("源码与纯函数守卫：后台 loginAction 不写 login 事件，站点三条成功路径仍写", () => {
  const site = fs.readFileSync(
    new URL("../src/app/(site)/login/actions.ts", import.meta.url),
    "utf8"
  );
  const admin = fs.readFileSync(new URL("../src/app/admin/actions.ts", import.meta.url), "utf8");
  const statSource = fs.readFileSync(new URL("../src/lib/stat.ts", import.meta.url), "utf8");

  assert.match(site, /import\s+\{\s*recordLoginStat\s*\}/);
  assert.equal((site.match(/await noteLogin\(ip\);/g) ?? []).length, 3);
  assert.match(statSource, /input\.path \?\? VISITOR_LOGIN_PATH/);
  assert.match(statSource, /ADMIN_LOGIN_PATH/);
  assert.match(statSource, /!isVisitorLoginPath\(path\)/);

  assert.match(admin, /export async function loginAction/);
  assert.doesNotMatch(admin, /recordLoginStat/);
  assert.doesNotMatch(admin, /kind\s*:\s*["']login["']/);

  assert.equal(stat.isVisitorLoginPath(stat.VISITOR_LOGIN_PATH), true);
  assert.equal(stat.isVisitorLoginPath("/register"), true);
  assert.equal(stat.isVisitorLoginPath(""), true);
  assert.equal(stat.isVisitorLoginPath(stat.ADMIN_LOGIN_PATH), false);
});

test("recordLoginStat：站点事件写 path='/login' 与脱敏 IP 段", async () => {
  await freshDb();
  stat.recordLoginStat({ ip: "203.0.113.10", ua: "Mozilla/5.0 TestAgent" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const row = await db.one<{ kind: string; path: string; ip_label: string }>(
    "SELECT kind, path, ip_label FROM stat_events ORDER BY id DESC LIMIT 1"
  );
  assert.equal(row?.kind, "login");
  assert.equal(row?.path, stat.VISITOR_LOGIN_PATH);
  assert.equal(row?.ip_label, "203.0.113.*");
});

test("recordLoginStat：显式后台路径被守卫拒绝，不写 login 事件", async () => {
  await freshDb();
  stat.recordLoginStat({
    ip: "203.0.113.11",
    ua: "Mozilla/5.0 AdminAgent",
    path: stat.ADMIN_LOGIN_PATH,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const row = await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM stat_events");
  assert.equal(Number(row?.c ?? 0), 0);
});

test("画像查询：后台登录路径被排除，站点登录仍计重复登录 IP 与登录时段", async () => {
  await freshDb();
  const base: StatRecord = {
    kind: "login",
    targetType: "site",
    targetId: 0,
    path: stat.VISITOR_LOGIN_PATH,
    channelSlug: "",
    visitorKey: "",
    sourceType: "direct",
    source: "",
    ipLabel: "203.0.113.*",
  };
  for (const visitorKey of ["site-a", "site-b", "site-c"]) {
    await stat.recordStat({ ...base, visitorKey });
  }
  for (const visitorKey of ["admin-a", "admin-b", "admin-c"]) {
    await stat.recordStat({ ...base, path: stat.ADMIN_LOGIN_PATH, visitorKey });
  }

  const dims = await stat.statDimensions();
  const online = dims.onlineIps.find((row) => row.label === "203.0.113.*");
  assert.equal(online?.hits, 3);
  assert.equal(online?.visitors, 3);
  assert.deepEqual(dims.repeatLogins.rows, [{ label: "203.0.113.*", logins: 3, visitors: 3 }]);
  assert.equal(dims.repeatLogins.total, 2);
  assert.equal(
    (await stat.statLoginHours(7)).reduce((sum, hour) => sum + hour.count, 0),
    3
  );
});
