#!/usr/bin/env node
/**
 * E2E 专用服务：复制一份数据库，起独立端口的 next（有 build 用 standalone，否则 dev）。
 * 由 Playwright 的 webServer 调用，不要手动常驻。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.E2E_PORT || 3200);
const root = process.cwd();
const dataDir = path.join(root, "data");
const srcDb = path.join(dataDir, "zhxb.db");
const e2eDb = path.join(dataDir, "e2e.db");

fs.mkdirSync(dataDir, { recursive: true });
if (fs.existsSync(srcDb)) {
  fs.copyFileSync(srcDb, e2eDb);
}

const hasBuild = fs.existsSync(path.join(root, ".next", "BUILD_ID"));
const standaloneDir = path.join(root, ".next", "standalone");
const standaloneServer = path.join(standaloneDir, "server.js");
const useStandalone = hasBuild && fs.existsSync(standaloneServer);
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

// standalone 产物不自动带 .next/static 与 public（Dockerfile 里是单独 COPY）。
// E2E 若直接用 standalone，必须先把这两块补齐，否则页面样式/脚本全 404。
if (useStandalone) {
  const staticSrc = path.join(root, ".next", "static");
  const staticDest = path.join(standaloneDir, ".next", "static");
  if (fs.existsSync(staticSrc) && !fs.existsSync(staticDest)) {
    fs.cpSync(staticSrc, staticDest, { recursive: true });
  }
  const publicSrc = path.join(root, "public");
  const publicDest = path.join(standaloneDir, "public");
  if (fs.existsSync(publicSrc) && !fs.existsSync(publicDest)) {
    fs.cpSync(publicSrc, publicDest, { recursive: true });
  }
}

console.log(
  `[e2e] ${useStandalone ? "standalone" : hasBuild ? "next start" : "next dev"} on :${PORT}`
);

const env = {
  ...process.env,
  DB_PATH: e2eDb,
  DISABLE_SCHEDULER: "1",
  // 全新库默认不种演示数据，e2e 断言依赖种子内容，所以测试进程必须显式打开
  SEED_DEMO: "1",
  // 生产构建下这三个值缺失时会生成随机值，E2E 的固定密码/固定 token 就会失效，
  // 所以测试进程必须显式给一组固定的测试凭据。
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || "zihai2026",
  ADMIN_SECRET: process.env.ADMIN_SECRET || "e2e-admin-secret",
  WORKER_TOKEN: process.env.WORKER_TOKEN || "e2e-worker-token",
  // E2E 会反复登录/评论，放大限流窗口，避免本地联调被自己限死
  RATE_LIMIT_MULTIPLIER: process.env.RATE_LIMIT_MULTIPLIER || "50",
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
