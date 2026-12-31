import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const node = process.execPath;
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "remote-exec.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remoteexecneg-"));
let pass = 0;
let total = 0;

function run(label, content, expect, wantCode, verify) {
  total++;
  const f = path.join(tmp, `cmd-${fs.readdirSync(tmp).length}.sh`);
  fs.writeFileSync(f, content);
  let out = "";
  let code = 0;
  try {
    out = execFileSync(node, [script, "--file", f], { encoding: "utf8" });
  } catch (e) {
    out = `${e.stdout || ""}${e.stderr || ""}`;
    code = e.status || 1;
  }
  const hit = code === wantCode && out.includes(expect) && (!verify || verify(out));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${code})`);
  if (hit) pass++;
  else console.log(out.slice(0, 200));
}

// 从 dry-run 输出里取回真正会传给远端的 base64，并解码回来逐字节检查。
function decoded(out) {
  const m = out.match(/\[remote-exec\] B64=([A-Za-z0-9+/=]+)/);
  return m ? Buffer.from(m[1], "base64").toString("utf8") : null;
}

// 与 run() 相同流程，但允许指定文件内容并给脚本追加额外 CLI 参数（如 --known-hosts / --print-b64）。
function runArgs(label, content, extraArgs, expect, wantCode, verify) {
  total++;
  const f = path.join(tmp, `cmd-${fs.readdirSync(tmp).length}.sh`);
  fs.writeFileSync(f, content);
  let out = "";
  let code = 0;
  try {
    out = execFileSync(node, [script, "--file", f, ...extraArgs], { encoding: "utf8" });
  } catch (e) {
    out = `${e.stdout || ""}${e.stderr || ""}`;
    code = e.status || 1;
  }
  const hit = code === wantCode && out.includes(expect) && (!verify || verify(out));
  console.log(`${hit ? "PASS" : "FAIL"} ${label} (exit=${code})`);
  if (hit) pass++;
  else console.log(out.slice(0, 200));
}

run("纯 ASCII 命令 dry-run 通过", "echo hello\necho world\n", "DRY-RUN：未连接远端", 0);
run("中文字符被拒并提示 \\u", "echo 中文\n", "\\u4e2d", 1);
run("dry-run 不执行 ssh（输出含 ssh command 但不连）", "echo ok\n", "ssh command", 0);

// I2（独立评审）：旧用例只断言 "ascii=ok"，即使完全没做 CRLF 归一也会 PASS。
// 现在必须同时：crlf 计数=2、B64 解码后不含 \r、且内容恰为 LF 版本。
// 隐私扫描 P2：解码依赖完整 B64 回显，故此例显式追加 --print-b64。
runArgs(
  "CRLF 被真正归一为 LF（B64 解码无 0D）",
  "echo a\r\necho b\r\n",
  ["--print-b64"],
  "crlf=2",
  0,
  (out) => {
    const s = decoded(out);
    return s !== null && !s.includes("\r") && s === "echo a\necho b\n";
  }
);

// 隐私扫描 P2：默认 dry-run 不再回显命令全文 base64（防 PII/命令进日志），
// 只输出长度指纹 B64LEN 与哈希指纹 B64SHA；显式 --print-b64 才有完整 B64=。
runArgs(
  "默认 dry-run 输出不含 B64= 但含 B64LEN 与 B64SHA 指纹",
  "echo secret-sql-query\n",
  [],
  "B64LEN=",
  0,
  // V5 评审补强：ssh command 行同样不得内嵌完整 base64（残余泄露面）。
  (out) =>
    !out.includes("B64=") &&
    out.includes("B64SHA=") &&
    !out.includes(Buffer.from("echo secret-sql-query\n").toString("base64"))
);

// 安全扫描 P2：默认必须 accept-new（拒绝主机密钥变化，阻断 SSH MitM），禁止回退到 no。
runArgs(
  "默认 dry-run 用 StrictHostKeyChecking=accept-new（禁 no）",
  "echo ok\n",
  [],
  "StrictHostKeyChecking=accept-new",
  0
);

// --known-hosts 指向真实文件：完全禁 TOFU，ssh 命令必须含 yes 与 UserKnownHostsFile。
const khFile = path.join(tmp, "known_hosts");
fs.writeFileSync(khFile, "");
runArgs(
  "--known-hosts 真实文件时 StrictHostKeyChecking=yes 且带 UserKnownHostsFile",
  "echo ok\n",
  ["--known-hosts", khFile],
  "StrictHostKeyChecking=yes",
  0,
  (out) => out.includes("UserKnownHostsFile=") && out.includes(khFile)
);

// --known-hosts 指向不存在的文件：exit 1 且报错带 [remote-exec] 前缀。
runArgs(
  "--known-hosts 文件不存在时 exit 1 且报错带 [remote-exec]",
  "echo ok\n",
  ["--known-hosts", path.join(tmp, "no-such-known-hosts")],
  "[remote-exec]",
  1,
  (out) => out.includes("--known-hosts 文件不存在")
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
