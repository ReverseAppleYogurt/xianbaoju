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

test("开发态不因缺省值报错，flags 只暴露布尔/计数", () => {
  assert.deepEqual(securityConfigIssues({}), []);
  const flags = securityFlags({});
  assert.deepEqual(Object.keys(flags).sort(), ["csp", "issueCount", "secretsReady", "trustProxy"]);
  assert.equal(flags.csp, false);
  assert.equal(flags.trustProxy, false);
  assert.equal(flags.secretsReady, true);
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
