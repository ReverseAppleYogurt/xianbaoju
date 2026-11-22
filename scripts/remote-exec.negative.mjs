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

run("纯 ASCII 命令 dry-run 通过", "echo hello\necho world\n", "DRY-RUN：未连接远端", 0);
run("中文字符被拒并提示 \\u", "echo 中文\n", "\\u4e2d", 1);
run("dry-run 不执行 ssh（输出含 ssh command 但不连）", "echo ok\n", "ssh command", 0);

// I2（独立评审）：旧用例只断言 "ascii=ok"，即使完全没做 CRLF 归一也会 PASS。
// 现在必须同时：crlf 计数=2、B64 解码后不含 \r、且内容恰为 LF 版本。
run("CRLF 被真正归一为 LF（B64 解码无 0D）", "echo a\r\necho b\r\n", "crlf=2", 0, (out) => {
  const s = decoded(out);
  return s !== null && !s.includes("\r") && s === "echo a\necho b\n";
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
