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
  const req = fs.readFileSync(path.join(process.cwd(), "src", "lib", "req.ts"), "utf8");
  assert.match(req, /trust === "cloudflare"/);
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
