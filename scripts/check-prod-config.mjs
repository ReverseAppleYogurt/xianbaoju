#!/usr/bin/env node
/**
 * 生产配置一致性门禁（2026-11-12 新增）
 *
 * 背景：2026-11-11 线上故障——首页能开，点任意站内链接整页崩到 error boundary。
 * 根因有两条都属于「测试环境与生产配置不一致」，CI 全绿也挡不住：
 *   1. playwright.config.ts 里 E2E 显式 CSP_TRUSTED_TYPES=off（注释写明与 Next 16 /
 *      Turbopack 的 chunk 加载器不兼容），但 deploy 的 env 模板留空 -> 生产默认强制
 *      require-trusted-types-for 'script' -> 软导航时 script.src 被拦 -> 页面崩。
 *   2. nginx 模板给页面路由继承 server 级 10r/s，而 App Router 首屏会并发几十个
 *      RSC prefetch（实测 58 个 ?_rsc=），一半以上 429，导航随即失败。
 *
 * 这个脚本把「生产必须怎么配」变成 fail-fast：配置写错时 verify 直接红，
 * 不再依赖「记得改」「线上碰运气」。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const issues = [];
const passes = [];

function read(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, "utf8");
}

function envValue(text, key) {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  return m ? m[1].trim() : null;
}

function expectOff(rel, required) {
  const text = read(rel);
  if (text === null) {
    if (required) issues.push(`${rel} 不存在（必需）`);
    return;
  }
  const v = envValue(text, "CSP_TRUSTED_TYPES");
  if (v === "off") {
    passes.push(`${rel}: CSP_TRUSTED_TYPES=off`);
    return;
  }
  issues.push(
    `${rel}: CSP_TRUSTED_TYPES=${v === null ? "缺失" : JSON.stringify(v)}，生产必须为 off。` +
      `Next 16/Turbopack 的 chunk 加载器直接 script.src=url，未走 TrustedScriptURL，` +
      `开启后站内点击会整页落到 error boundary。`
  );
}

// 1) env 模板三处必须一致（.env.example 入库、generate-secrets 生成、.env.production 实配）
expectOff(".env.example", true);

const gen = read("deploy/generate-secrets.mjs");
if (gen === null) {
  issues.push("deploy/generate-secrets.mjs 不存在");
} else if (!/"CSP_TRUSTED_TYPES=off"/.test(gen)) {
  issues.push(
    `deploy/generate-secrets.mjs 生成的模板必须写 CSP_TRUSTED_TYPES=off（当前没有），` +
      `否则每台新机器初始化都会踩同一个坑。`
  );
} else {
  passes.push("deploy/generate-secrets.mjs: 生成 CSP_TRUSTED_TYPES=off");
}

expectOff("deploy/.env.production", false);
expectOff(".env.local", false);

// 2) nginx 模板：页面路由必须用独立宽桶，不能继承 10r/s
const limits = read("deploy/nginx-limits.conf");
if (limits === null) {
  issues.push("deploy/nginx-limits.conf 不存在");
} else if (!/zone=xbj_page/.test(limits)) {
  issues.push(
    `deploy/nginx-limits.conf 缺少 xbj_page zone。App Router 首屏会并发几十个 RSC prefetch，` +
      `继承 server 级 10r/s 会让一半以上 429，用户点链接后渲染失败。`
  );
} else {
  passes.push("deploy/nginx-limits.conf: 定义了 xbj_page zone");
}

const nginx = read("deploy/nginx.conf");
if (nginx === null) {
  issues.push("deploy/nginx.conf 不存在");
} else {
  const block = /location \/ \{([\s\S]*?)\n {4}\}/.exec(nginx);
  if (!block) {
    issues.push("deploy/nginx.conf 里找不到 location / { ... } 块");
  } else if (!/limit_req\s+zone=xbj_page/.test(block[1])) {
    issues.push(
      `deploy/nginx.conf 的 location / 没有使用 xbj_page（页面路由仍继承 server 级闸门），` +
        `首屏 RSC prefetch 会被打成 429。`
    );
  } else {
    passes.push("deploy/nginx.conf: location / 使用 xbj_page");
  }
}

// 3) 反向检查：E2E 与生产不能继续各说各话
const pw = read("playwright.config.ts");
if (pw && /CSP_TRUSTED_TYPES:\s*"off"/.test(pw) && issues.length === 0) {
  passes.push("playwright.config.ts 与生产配置口径一致（都是 off）");
}

for (const p of passes) console.log(`  ✔ ${p}`);
for (const i of issues) console.log(`  ✘ ${i}`);

if (issues.length > 0) {
  console.log(`\n结果：FAIL（${issues.length} 条生产配置不一致）`);
  console.log("修复参考：docs/BUG经验录.md 或 deploy/.env.production 的 CSP_TRUSTED_TYPES。");
  process.exit(1);
}
console.log(`\n结果：PASS（${passes.length} 项生产配置与已知故障约束一致）`);
