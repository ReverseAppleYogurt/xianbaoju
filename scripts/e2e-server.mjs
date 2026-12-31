#!/usr/bin/env node
/**
 * E2E 专用服务：复制一份数据库，起独立端口的 next（有 build 用 standalone，否则 dev）。
 * 由 Playwright 的 webServer 调用，不要手动常驻。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// e2e.db 含生产用户数据副本，创建起收紧权限
process.umask(0o077);

const PORT = Number(process.env.E2E_PORT || 3200);
const root = process.cwd();
const dataDir = path.join(root, "data");
const srcDb = path.join(dataDir, "zhxb.db");
const e2eDb = path.join(dataDir, "e2e.db");

fs.mkdirSync(dataDir, { recursive: true });
if (fs.existsSync(srcDb)) {
  // 不能直接 copyFileSync：数据层已切 WAL，只复制主库会丢掉最新写入甚至拿到不一致快照。
  // 走 SQLite 在线备份 API 自动包含 WAL；先清掉上一轮 e2e 残留的 -wal/-shm 防止错配。
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${e2eDb}${suffix}`, { force: true });
  const handle = new Database(srcDb, { readonly: true, fileMustExist: true });
  try {
    await handle.backup(e2eDb);
  } finally {
    handle.close();
  }
  fs.chmodSync(e2eDb, 0o600);
}

// 本地取证可用 E2E_FORCE_DEV=1 绕过陈旧 .next/BUILD_ID，
// 避免为了跑最新源码去重建与其他会话共用的 .next。CI 干净 runner 不需要该开关。
const hasBuild =
  process.env.E2E_FORCE_DEV !== "1" && fs.existsSync(path.join(root, ".next", "BUILD_ID"));
const standaloneDir = path.join(root, ".next", "standalone");
const standaloneServer = path.join(standaloneDir, "server.js");
const useStandalone = hasBuild && fs.existsSync(standaloneServer);
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

// standalone 产物不自动带 .next/static 与 public（Dockerfile 里是单独 COPY）。
// E2E 若直接用 standalone，必须先把这两块补齐，否则页面样式/脚本全 404。
if (useStandalone) {
  const staticSrc = path.join(root, ".next", "static");
  const staticDest = path.join(standaloneDir, ".next", "static");
  if (fs.existsSync(staticSrc)) {
    // 强制同步：旧构建残留的 static 目录不得跳过更新
    fs.rmSync(staticDest, { recursive: true, force: true });
    fs.cpSync(staticSrc, staticDest, { recursive: true });
  }
  const publicSrc = path.join(root, "public");
  const publicDest = path.join(standaloneDir, "public");
  if (fs.existsSync(publicSrc)) {
    fs.rmSync(publicDest, { recursive: true, force: true });
    fs.cpSync(publicSrc, publicDest, { recursive: true });
  }
}

console.log(
  `[e2e] ${useStandalone ? "standalone" : hasBuild ? "next start" : "next dev"} on :${PORT}`
);

// 凭据由 playwright.config.ts 单点生成并注入；缺失即失败，不再回退到仓库里的固定口令
for (const key of ["ADMIN_PASSWORD", "ADMIN_SECRET", "WORKER_TOKEN"]) {
  if (!process.env[key]) {
    console.error(`[e2e] 缺少 ${key}：请通过 playwright.config.ts 注入运行时凭据`);
    process.exit(2);
  }
}

const env = {
  ...process.env,
  DB_PATH: e2eDb,
  DISABLE_SCHEDULER: "1",
  // 全新库默认不种演示数据，e2e 断言依赖种子内容，所以测试进程必须显式打开
  SEED_DEMO: "1",
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  ADMIN_SECRET: process.env.ADMIN_SECRET,
  WORKER_TOKEN: process.env.WORKER_TOKEN,
  // E2E 会反复登录/评论，放大限流窗口，避免本地联调被自己限死
  RATE_LIMIT_MULTIPLIER: process.env.RATE_LIMIT_MULTIPLIER || "50",
  // 仅 e2e 开明文镜像（login_codes_e2e_plain），供 spec 直接读验证码；
  // login_codes.code 本身仍是 HMAC 摘要，生产/默认不建该表
  E2E_PLAIN_LOGIN_CODES: "1",
  NEXT_TELEMETRY_DISABLED: "1",
};

const child = useStandalone
  ? spawn(process.execPath, [standaloneServer], {
      cwd: standaloneDir,
      env: { ...env, PORT: String(PORT), HOSTNAME: "127.0.0.1" },
      stdio: "inherit",
    })
  : spawn(process.execPath, [nextBin, ...(hasBuild ? ["start"] : ["dev"]), "-p", String(PORT)], {
      cwd: root,
      env,
      stdio: "inherit",
    });

const stop = () => child.kill("SIGTERM");
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("exit", (code) => process.exit(code ?? 0));
