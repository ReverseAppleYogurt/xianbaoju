#!/usr/bin/env node
/**
 * 线报局 · 免费临时隧道保活（localhost.run，零下载 / 无需注册）。
 *
 * 背景：免费隧道空闲会被服务端回收，而 SSH 进程可能还活着，
 * 表现为「进程在、公网打不开 / no tunnel / 502」。
 * 做法：每 60 秒主动打一次 /api/health 保活；失败即重建会话，
 * 并把当前公网地址写到 deploy/tunnel-url.txt（重连后地址会变）。
 *
 * 由 WMI 创建进程常驻（与 npm run dev:restart 同一套方式），不要在前台直接跑。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const urlFile = path.join(dir, "tunnel-url.txt");
const statusLog = path.join(dir, "tunnel-keepalive.log");
const port = Number(process.env.PORT || 3000);
const ssh = process.env.SSH_BIN || "C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe";

const stamp = () => new Date().toISOString();
const log = (msg) => fs.appendFileSync(statusLog, `${stamp()} ${msg}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startTunnel() {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=NUL",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "ExitOnForwardFailure=yes",
    "-R",
    `80:127.0.0.1:${port}`,
    "nokey@localhost.run",
  ];
  const child = spawn(ssh, args, { windowsHide: true });
  const state = { child, url: "", buffer: "", alive: true };

  const onData = (chunk) => {
    state.buffer += chunk.toString("utf8");
    // 服务端会打印一大段二维码，别让缓冲区无限增长
    if (state.buffer.length > 200_000) state.buffer = state.buffer.slice(-50_000);
    if (!state.url) {
      // 只认十六进制随机子域：欢迎信息里的 admin.localhost.run / docs 链接不能当隧道地址
      const hit = state.buffer.match(/https:\/\/[a-f0-9]{12,}\.(?:lhr\.life|localhost\.run)/);
      if (hit) {
        state.url = hit[0];
        fs.writeFileSync(urlFile, state.url);
        log(`隧道已建立 ${state.url}`);
      }
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("error", (err) => {
    state.alive = false;
    log(`ssh 启动失败：${err.message}`);
  });
  child.on("exit", (code) => {
    state.alive = false;
    log(`ssh 退出，code=${code}`);
  });
  return state;
}

async function main() {
  log("保活进程启动");
  for (;;) {
    log("正在建立隧道");
    const t = startTunnel();
    for (let i = 0; i < 30 && t.alive && !t.url; i++) await sleep(2000);

    if (!t.url) {
      log("60 秒内没拿到公网地址，5 秒后重试");
      try {
        t.child.kill();
      } catch {
        /* 已经退出 */
      }
      await sleep(5000);
      continue;
    }

    // 免费隧道偶发单次抖动，连续 2 次失败才换地址，避免公网地址频繁变动
    let failures = 0;
    while (t.alive) {
      await sleep(60_000);
      if (!t.alive) break;
      try {
        const res = await fetch(`${t.url}/api/health`, { signal: AbortSignal.timeout(25_000) });
        if (res.ok) {
          failures = 0;
        } else {
          failures += 1;
          log(`保活返回 ${res.status}（${failures}/2）`);
          if (failures >= 2) break;
        }
      } catch (err) {
        failures += 1;
        log(`保活失败（${failures}/2）：${err.message}`);
        if (failures >= 2) break;
      }
    }

    log("旧隧道已失效，清理并重建");
    try {
      t.child.kill();
    } catch {
      /* 已经退出 */
    }
    await sleep(3000);
  }
}

main().catch((err) => {
  log(`保活进程异常：${err.stack || err.message}`);
  process.exitCode = 1;
});
