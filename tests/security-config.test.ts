import test from "node:test";
import assert from "node:assert/strict";
import { securityConfigIssues, securityFlags } from "../src/lib/security-config.ts";

const ready = {
  NODE_ENV: "production",
  ADMIN_PASSWORD: "p",
  ADMIN_SECRET: "a",
  WORKER_TOKEN: "w",
  USER_SECRET: "u",
  IMG_PROXY_SECRET: "i",
  TRUST_PROXY: "nginx",
};

test("生产缺少关键密钥会给出 critical 级问题", () => {
  const issues = securityConfigIssues({ NODE_ENV: "production" });
  const codes = issues.map((issue) => issue.code);
  assert.ok(codes.includes("admin-password-missing"));
  assert.ok(codes.includes("admin-secret-missing"));
  assert.ok(codes.includes("worker-token-missing"));
  assert.equal(issues.filter((issue) => issue.level === "critical").length >= 3, true);
});

test("生产密钥齐全且互不复用则 secretsReady=true", () => {
  const issues = securityConfigIssues(ready);
  assert.equal(issues.filter((issue) => issue.level === "critical").length, 0);
  const flags = securityFlags(ready);
  assert.equal(flags.secretsReady, true);
  assert.equal(flags.trustProxy, true);
  assert.equal(flags.csp, true);
  assert.equal(flags.issueCount, 0);
});

test("密钥复用会被识别为 critical", () => {
  const issues = securityConfigIssues({ ...ready, WORKER_TOKEN: "a" });
  assert.ok(
    issues.some((issue) => issue.code === "worker-token-reused" && issue.level === "critical")
  );
  assert.equal(securityFlags({ ...ready, USER_SECRET: "a" }).secretsReady, false);
});

test("NODE_ENV 误配也按生产口径告警，flags 只暴露布尔/计数", () => {
  const issues = securityConfigIssues({});
  assert.ok(issues.some((issue) => issue.level === "critical"));
  const flags = securityFlags({});
  assert.deepEqual(Object.keys(flags).sort(), ["csp", "issueCount", "secretsReady", "trustProxy"]);
  assert.equal(flags.csp, true);
  assert.equal(flags.trustProxy, false);
  assert.equal(flags.secretsReady, false);
});

test("只有双条件显式放行的开发态才豁免告警", async () => {
  const { insecureDevAllowed } = await import("../src/lib/security-config.ts");
  const dev = { NODE_ENV: "development", ALLOW_INSECURE_DEV: "1" };
  assert.equal(insecureDevAllowed(dev), true);
  assert.equal(insecureDevAllowed({ NODE_ENV: "development" }), false);
  assert.equal(insecureDevAllowed({ NODE_ENV: "production", ALLOW_INSECURE_DEV: "1" }), false);
  assert.deepEqual(securityConfigIssues(dev), []);
  assert.equal(securityFlags(dev).secretsReady, true);
  assert.ok(securityConfigIssues({ NODE_ENV: "development" }).length > 0);
});

test("探针的 csp 判断与 cspEnabled 一致（dev 下强制开关不生效）", () => {
  assert.equal(securityFlags({ NODE_ENV: "development", CSP_ENFORCE: "1" }).csp, false);
  assert.equal(securityFlags({ CSP_ENFORCE: "1" }).csp, true);
  assert.equal(securityFlags({ NODE_ENV: "production" }).csp, true);
});

test("TRUST_PROXY 缺失是 warn 而不是 critical", () => {
  const issues = securityConfigIssues({ ...ready, TRUST_PROXY: "" });
  const trust = issues.find((issue) => issue.code === "trust-proxy-missing");
  assert.equal(trust?.level, "warn");
  assert.equal(securityFlags({ ...ready, TRUST_PROXY: "" }).secretsReady, true);
});

test("CSP Report-Only 灰度时探针不再谎报强制，且只算 warn", () => {
  const grey = { ...ready, CSP_REPORT_ONLY: "1" };
  assert.equal(securityFlags(grey).csp, false);
  assert.equal(securityFlags(grey).secretsReady, true);
  assert.equal(securityFlags(grey).issueCount, 1);
  assert.ok(
    securityConfigIssues(grey).some(
      (issue) => issue.code === "csp-report-only" && issue.level === "warn"
    )
  );
  assert.equal(securityFlags({ ...ready, CSP_REPORT_ONLY: "0" }).csp, true);
  assert.equal(securityFlags({ NODE_ENV: "development", CSP_REPORT_ONLY: "1" }).csp, false);
});

// 运维脚本安全缺陷的源码回归断言：只读源码，不执行真实 soak，不触碰真实密钥或数据库
const readScript = async (relative: string) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  return fs.readFileSync(path.join(path.resolve(import.meta.dirname, ".."), relative), "utf8");
};

test("soak.mjs：临时库 077 umask + 0600 权限 + 退出/信号钩子清理", async () => {
  const src = await readScript("scripts/soak.mjs");
  const umaskAt = src.indexOf("process.umask(0o077)");
  const mkdtempAt = src.indexOf("fs.mkdtempSync(");
  const chmodDirAt = src.indexOf("fs.chmodSync(tmpDir, 0o700)");
  const chmodDbAt = src.indexOf("fs.chmodSync(db, 0o600)");
  const cleanupAt = src.indexOf("function cleanup()");
  const rmAt = src.indexOf("fs.rmSync(tmpDir,", cleanupAt);
  assert.ok(umaskAt >= 0, "soak.mjs 必须在创建临时目录前 process.umask(0o077)");
  assert.ok(mkdtempAt > umaskAt, "umask 必须早于 mkdtempSync");
  assert.ok(
    chmodDirAt > mkdtempAt && chmodDbAt > chmodDirAt,
    "临时目录 0700、库文件 0600 显式收紧"
  );
  assert.ok(cleanupAt >= 0 && rmAt > cleanupAt, "cleanup 必须删除 tmpDir");
  assert.ok(src.lastIndexOf("cleanup();") > chmodDbAt, "主流程 finally 必须调用 cleanup");
  assert.ok(src.includes('process.on("exit", cleanup)'), "正常退出必须清理临时库");
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    assert.ok(src.includes(`"${sig}"`) && src.includes("process.on(sig"), `必须捕获 ${sig}`);
  }
  assert.ok(src.includes('process.on("uncaughtException"'), "未捕获异常必须清理");
});

test("rotate-secrets.mjs：4 字段全命中 fail-closed 且保留原换行", async () => {
  const src = await readScript("scripts/rotate-secrets.mjs");
  const eolAt = src.indexOf("const eol =");
  const hitsAt = src.indexOf("hits.add(");
  const missingAt = src.indexOf("const missing = FIELDS.filter(");
  const appliedAt = src.indexOf("applied: true");
  const exitAt = src.indexOf("process.exit(1)", missingAt);
  assert.ok(
    eolAt >= 0 && src.includes('"\\r\\n"') && src.includes(".join(eol)"),
    "必须按原文件换行写回，不能硬编码 join('\\n')"
  );
  assert.ok(hitsAt > eolAt, "必须记录命中字段");
  assert.ok(missingAt > hitsAt && exitAt > missingAt, "未命中必须 fail-closed 退出");
  assert.ok(appliedAt > exitAt, "applied:true 必须排在字段校验之后");
  assert.ok(!src.includes('.join("\\n")'), "不得静默把 CRLF 转 LF");
});

test("restore.mjs：--force 先删已存在目标并在 finally 清理临时文件", async () => {
  const src = await readScript("scripts/restore.mjs");
  const rmToAt = src.indexOf("fs.rmSync(to,");
  const renameAt = src.indexOf("fs.renameSync(tmp, to)");
  const finallyAt = src.lastIndexOf("} finally {");
  const rmTmpAt = src.indexOf("fs.rmSync(tmp,", finallyAt);
  assert.ok(rmToAt >= 0 && rmToAt < renameAt, "rename 前必须先删除已存在目标");
  assert.ok(src.includes("if (force && fs.existsSync(to))"), "删除目标必须受 --force 约束");
  assert.ok(finallyAt > renameAt && rmTmpAt > finallyAt, "finally 必须清理 tmp");
});

test("e2e-server.mjs：在线备份含 WAL 且强制同步 standalone 静态目录", async () => {
  const src = await readScript("scripts/e2e-server.mjs");
  const backupAt = src.indexOf("new Database(srcDb");
  const walRmAt = src.indexOf("${e2eDb}${suffix}");
  const staticRmAt = src.indexOf("fs.rmSync(staticDest,");
  const staticCpAt = src.indexOf("fs.cpSync(staticSrc, staticDest,");
  assert.ok(!src.includes("fs.copyFileSync(srcDb, e2eDb)"), "不得只复制主库而丢弃 WAL");
  assert.ok(walRmAt >= 0 && walRmAt < backupAt, "在线备份前须清理残留 WAL/SHM");
  assert.ok(
    backupAt >= 0 && src.includes("await handle.backup(e2eDb)"),
    "必须使用 SQLite 在线备份"
  );
  assert.ok(staticRmAt >= 0 && staticCpAt > staticRmAt, "静态目录必须强制重建同步");
  assert.ok(!src.includes("!fs.existsSync(staticDest)"), "不得因 static 目录已存在而跳过同步");
});
