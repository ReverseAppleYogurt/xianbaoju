#!/usr/bin/env node
/**
 * 远程命令安全封装（对应 ci-suggestions #27）：统一「纯 ASCII 断言 + UTF-8 base64 + ssh | base64 -d | bash -s」，
 * 消除各会话手写 base64 时 PS5 无 BOM 中文脚本变乱码的坑（BUG经验录 15.3 / 24.6）。
 *
 * 默认 DRY-RUN：只校验并打印将要执行的 ssh 命令，不连远端、不执行。
 * 只有显式 --execute 才真跑 ssh（仍需本机有密钥、目标可达）。
 *
 * 用法：
 *   node scripts/remote-exec.mjs --file <cmd.sh> [--host ubuntu@IP] [--key <pem>] [--dry-run]
 *   node scripts/remote-exec.mjs --file <cmd.sh> --execute     # 真执行
 *
 * 输入文件要求：内容必须纯 ASCII（含非 ASCII 字符直接拒绝，提示改用 \uXXXX 转义或独立 UTF-8 数据文件）。
 * 退出码：0 = 校验通过（dry-run）或执行成功；1 = 校验失败/执行失败。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const fileIdx = argv.indexOf("--file");
const hostIdx = argv.indexOf("--host");
const keyIdx = argv.indexOf("--key");
const execute = argv.includes("--execute");
const file = fileIdx >= 0 ? argv[fileIdx + 1] : null;
const host = hostIdx >= 0 ? argv[hostIdx + 1] : "ubuntu@43.143.21.3";
const key = keyIdx >= 0 ? argv[keyIdx + 1] : "C:\\Users\\Administrator\\.ssh\\1.pem";

if (!file) {
  console.error("[remote-exec] 必须给 --file <命令文件>");
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error(`[remote-exec] 找不到 ${file}`);
  process.exit(1);
}
const raw = fs.readFileSync(file);
const text = raw.toString("utf8");

// ASCII 断言：逐字节检查（>0x7F 即非 ASCII），给出首个违规行号与字符
const bad = [];
text.split(/\r?\n/).forEach((line, i) => {
  for (let j = 0; j < line.length; j++) {
    const c = line.charCodeAt(j);
    if (c > 0x7f) {
      bad.push({
        line: i + 1,
        col: j + 1,
        ch: line[j],
        code: `\\u${c.toString(16).padStart(4, "0")}`,
      });
    }
  }
});
if (bad.length) {
  console.error(
    "[remote-exec] 命令文件必须纯 ASCII（PS5 无 BOM 中文会变乱码，BUG经验录 15.3/24.6）："
  );
  bad
    .slice(0, 10)
    .forEach((b) =>
      console.error(
        `  L${b.line}:${b.col} '${b.ch}' -> ${b.code}（改用 ${b.code} 或独立 UTF-8 数据文件）`
      )
    );
  process.exit(1);
}

// LF 归一（CRLF 会让远端 bash 报 \r 错误，BUG经验录 11.1）；base64 用 UTF-8（此处已是纯 ASCII）
// I2（独立评审 2026-11-22）：输出 crlf 计数与完整 B64，供负测解码验证真的归一（不再是假绿）。
const crlf = (text.match(/\r\n/g) ?? []).length;
const normalized = text.replace(/\r\n/g, "\n");
const b64 = Buffer.from(normalized, "utf8").toString("base64");
const sshCmd = `ssh -i "${key}" -o StrictHostKeyChecking=no -o ConnectTimeout=20 "${host}" "echo ${b64} | base64 -d | bash -s"`;

console.log(
  `[remote-exec] file=${path.resolve(file)} bytes=${raw.length} ascii=ok crlf=${crlf} b64len=${b64.length}B`
);
console.log(`[remote-exec] B64=${b64}`);
console.log(`[remote-exec] ssh command (${sshCmd.length} chars):`);
console.log(sshCmd);
if (!execute) {
  console.log("[remote-exec] DRY-RUN：未连接远端。加 --execute 才真执行。");
  process.exit(0);
}

const r = spawnSync(
  "ssh",
  [
    "-i",
    key,
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "ConnectTimeout=20",
    host,
    `echo ${b64} | base64 -d | bash -s`,
  ],
  { stdio: "inherit" }
);
console.log(`[remote-exec] execute exit=${r.status}`);
process.exit(r.status ?? 1);
