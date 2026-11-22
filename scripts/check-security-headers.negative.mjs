#!/usr/bin/env node
/**
 * 安全头护栏负向用例（#24 / I3）：起本地 HTTP server 喂受控响应，
 * 验证 check-security-headers.mjs 真能判红，而不是靠「文案断言」自证。
 * 全程只监听 127.0.0.1 的临时端口，不碰线上、不读 .env。
 */
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "check-security-headers.mjs");
const root = path.resolve(here, "..");

const FULL_CSP =
  "default-src 'self'; script-src 'self' 'nonce-abc123' 'strict-dynamic'; style-src-elem 'self'";
const fullHeaders = () => ({
  "content-security-policy": FULL_CSP,
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=()",
  "cross-origin-resource-policy": "same-origin",
  "reporting-endpoints": 'csp-endpoint="https://example.com/csp"',
});

async function withServer(headers, fn) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, headers);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(url);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// 必须异步：spawnSync 会阻塞父进程 event loop，同进程里的 HTTP server 无法 accept，
// 子进程 fetch 会一直挂到超时（实测 exit=null 的假红）。
function run(url) {
  return new Promise((resolve) => {
    const cp = spawn(process.execPath, [script, url], { cwd: root });
    let stdout = "";
    let stderr = "";
    cp.stdout.setEncoding("utf8");
    cp.stderr.setEncoding("utf8");
    cp.stdout.on("data", (d) => (stdout += d));
    cp.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => cp.kill("SIGTERM"), 15_000);
    cp.on("close", (code, signal) => {
      clearTimeout(timer);
      let verdict = null;
      try {
        verdict = JSON.parse(stdout);
      } catch {
        /* ignore */
      }
      resolve({ code, signal, verdict, out: `${stdout}${stderr}` });
    });
  });
}

let pass = 0;
let total = 0;
const check = (label, ok, detail) => {
  total++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (ok) pass++;
};

{
  const r = await withServer(fullHeaders(), run);
  check("完整安全头基线 exit=0", r.code === 0 && r.verdict?.ok === true, `exit=${r.code}`);
}
{
  const h = fullHeaders();
  h["content-security-policy"] = "default-src 'self'; style-src-elem 'self'";
  const r = await withServer(h, run);
  check(
    "CSP 缺 nonce/strict-dynamic 被抓",
    r.code === 1 && r.verdict?.failed?.includes("csp-nonce"),
    `exit=${r.code} failed=${JSON.stringify(r.verdict?.failed)}`
  );
}
{
  const h = fullHeaders();
  h["content-security-policy"] = `${FULL_CSP}; require-trusted-types-for 'script'`;
  const r = await withServer(h, run);
  check(
    "下发 Trusted Types 指令被抓",
    r.code === 1 && r.verdict?.failed?.includes("trusted-types-off"),
    `exit=${r.code} failed=${JSON.stringify(r.verdict?.failed)}`
  );
}
{
  const h = fullHeaders();
  delete h["strict-transport-security"];
  const r = await withServer(h, run);
  check(
    "缺 HSTS 被抓",
    r.code === 1 && r.verdict?.failed?.includes("hsts"),
    `exit=${r.code} failed=${JSON.stringify(r.verdict?.failed)}`
  );
}

console.log(`\n结果: ${pass}/${total} pass`);
process.exit(pass === total ? 0 : 1);
