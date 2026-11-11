import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const conf = fs.readFileSync(path.join(process.cwd(), "deploy", "nginx.conf"), "utf8");

test("反代显式透传 CSP 与 Reporting-Endpoints，且不覆盖/隐藏它们", () => {
  assert.match(conf, /proxy_pass_header\s+Content-Security-Policy\s*;/);
  assert.match(conf, /proxy_pass_header\s+Reporting-Endpoints\s*;/);
  assert.ok(!/add_header\s+Content-Security-Policy/i.test(conf));
  assert.ok(!/proxy_hide_header\s+Content-Security-Policy/i.test(conf));
});

test("反代清空的客户端可伪造 IP 头，且不再信任 CF-Connecting-IP", () => {
  assert.match(conf, /proxy_set_header\s+CF-Connecting-IP\s+""/);
  // 采信规则已收口到单一实现 lib/client-ip.ts（req.ts 与 proxy.ts 共用）
  const ipSrc = fs.readFileSync(path.join(process.cwd(), "src", "lib", "client-ip.ts"), "utf8");
  assert.match(ipSrc, /mode === "cloudflare"/);
});

test("反代基础加固：隐藏版本、限流状态码、超时与 Server 头", () => {
  assert.match(conf, /server_tokens\s+off\s*;/);
  assert.match(conf, /limit_req_status\s+429\s*;/);
  assert.match(conf, /limit_conn_status\s+429\s*;/);
  assert.match(conf, /client_body_timeout\s+15s\s*;/);
  assert.match(conf, /client_header_timeout\s+15s\s*;/);
  assert.match(conf, /send_timeout\s+30s\s*;/);
  assert.match(conf, /proxy_hide_header\s+Server\s*;/);
});

test("每个 location 都有闸门，SSE/采集接口不被 server 级兜底漏掉", () => {
  const limits = fs.readFileSync(path.join(process.cwd(), "deploy", "nginx-limits.conf"), "utf8");
  assert.match(conf, /limit_req\s+zone=xbj_req/);
  assert.match(conf, /location \/api\/feed\/stream \{[^}]*limit_req\s+zone=xbj_sse/s);
  assert.match(conf, /location \/api\/worker\/ \{[^}]*limit_req\s+zone=xbj_worker/s);
  assert.match(conf, /limit_conn\s+xbj_conn\s+6/);
  assert.match(limits, /zone=xbj_sse/);
  assert.match(limits, /zone=xbj_worker/);
});

test("x-real-ip 只在 nginx 明确重写该头时才采信，真实密钥不进构建上下文", () => {
  const ipSrc = fs.readFileSync(path.join(process.cwd(), "src", "lib", "client-ip.ts"), "utf8");
  assert.match(ipSrc, /if \(mode === "nginx"\)/);
  // req.ts 必须委托给同一份实现，禁止再写一份自己的采信逻辑
  const req = fs.readFileSync(path.join(process.cwd(), "src", "lib", "req.ts"), "utf8");
  assert.match(req, /clientIpFromHeaders\(/);
  assert.ok(!/x-forwarded-for/.test(req), "req.ts 不应再自带转发头解析");
  const ignore = fs.readFileSync(path.join(process.cwd(), ".dockerignore"), "utf8");
  assert.match(ignore, /\*\*\/\.env\.\*/);
  assert.match(ignore, /deploy\/tunnel-url\.txt/);
});
