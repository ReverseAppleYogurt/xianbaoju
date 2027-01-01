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
 *  3) 2026-12-04 #47：实例靠手工补的 /root.txt（阿里妈妈验证）不在模板里，
 *     setup-server.sh 重跑会覆盖；三个 server 块都要精确 location 直出 verification。
 *
 * 这个脚本把「生产必须怎么配」变成 fail-fast：配置写错时 verify 直接红，
 * 不再依赖「记得改」「线上碰运气」。
 *
 * 用法：node scripts/check-prod-config.mjs [--self-test]
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const selfTest = process.argv.includes("--self-test");
const SERVER_LABELS = ["内部 80 default_server", "443", "公网 80 主域"];
const VERIFICATION_ROOT = "/var/www/verification";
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

function serverBlocks(text) {
  return text.match(/^server\s*\{[\s\S]*?^\}/gm) ?? [];
}

function rootTxtOkay(block) {
  const loc = /location\s*=\s*\/root\.txt\s*\{([\s\S]*?)\n {4}\}/.exec(block);
  if (!loc) return false;
  return new RegExp(`^\\s*root\\s+${VERIFICATION_ROOT}\\s*;`, "m").test(loc[1]);
}

// #47：三个 server 块都必须有 /root.txt 精确 location，root 指向 verification。
// 旧 .negative.mjs 的夹具只有裸 location /，既无 server 块也无 __DOMAIN__ 占位符；
// 只在真实模板形态下断言，避免把合成夹具误判为模板漂移。
function checkRootTxtLocations(text) {
  const result = { issues: [], passes: [] };
  if (!/__DOMAIN__/.test(text) && !/^server\s*\{/m.test(text)) return result;

  const blocks = serverBlocks(text);
  if (blocks.length !== SERVER_LABELS.length) {
    result.issues.push(
      `deploy/nginx.conf 应有 3 个 server 块，当前 ${blocks.length} 个；` +
        `/root.txt 必须覆盖内部 80、443 与公网 80。`
    );
    return result;
  }

  blocks.forEach((block, idx) => {
    const label = SERVER_LABELS[idx];
    if (rootTxtOkay(block)) {
      result.passes.push(`deploy/nginx.conf ${label}: /root.txt 直出 ${VERIFICATION_ROOT}`);
    } else {
      result.issues.push(
        `deploy/nginx.conf ${label} 缺少 location = /root.txt（root ${VERIFICATION_ROOT}）；` +
          `重跑 setup-server.sh 会让 /root.txt 回到 301/404，阿里妈妈验证回归。`
      );
    }
  });
  return result;
}

function runSelfTest() {
  const one = [
    "server {",
    "    location = /root.txt {",
    `        root ${VERIFICATION_ROOT};`,
    '        default_type "text/plain";',
    "        access_log off;",
    "    }",
    "    location / {",
    "        return 301 https://$host$request_uri;",
    "    }",
    "}",
  ].join("\n");
  const good = Array.from({ length: SERVER_LABELS.length }, () => one).join("\n");
  const total = SERVER_LABELS.length;
  const baseline = checkRootTxtLocations(good);
  if (baseline.issues.length > 0) {
    console.log("✘ 内存夹具基线未通过，负测无效");
    for (const i of baseline.issues) console.log(`  ✘ ${i}`);
    console.log(`\n负向用例：0/${total} 被正确捕获`);
    process.exit(1);
  }

  let pass = 0;
  for (let idx = 0; idx < total; idx++) {
    const blocks = serverBlocks(good);
    blocks[idx] = blocks[idx].replace(/location\s*=\s*\/root\.txt\s*\{[\s\S]*?\n {4}\}\n?/, "");
    const bad = checkRootTxtLocations(blocks.join("\n"));
    const caught = bad.issues.some((i) => i.includes(SERVER_LABELS[idx]));
    console.log(
      `${caught ? "✔" : "✘"} 删除${SERVER_LABELS[idx]}的 /root.txt ${caught ? "被抓" : "未抓"}`
    );
    if (caught) pass++;
  }
  console.log(`\n负向用例：${pass}/${total} 被正确捕获`);
  process.exit(pass === total ? 0 : 1);
}

if (selfTest) runSelfTest();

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

// #64：根目录散落的 .env.local.bak-<ts> 会被 deploy/verify-deployment.sh 的 env_leak_diag
// 判为 unexpected .env files 并阻断 CD（复发 2 次）。这里给出明确收容指引，
// 而不是放宽 env 白名单：只移动不删除，且不得动 .env.local / .env.example 本体。
const ROOT_BAK_RE = /^\.env\.local\.bak-[^/\\]+$/;
for (const name of fs.readdirSync(ROOT)) {
  if (!ROOT_BAK_RE.test(name)) continue;
  issues.push(
    `根目录存在备份文件 ${name}：deploy/verify-deployment.sh 会判 env-leak FAIL 并阻断 CD。` +
      `修复：mkdir -p .deploy-backup/env-backups && mv ${name} .deploy-backup/env-backups/` +
      `（只移动不删除；.deploy-backup/<目录>/.env.local.bak-* 受 env-leak 探针放行，勿动 .env.local/.env.example）。`
  );
}

// 1b) 构建镜像源（2026-11-16 扫描 B2）：setup-server.sh 从 .env.production 生成 .env.local，
// 模板缺这两个键时 compose build.args 会回落官方源，国内构建卡 6+ 分钟（BUG经验录 16.5）。
// 生成器与模板必须同时带键，避免「新机器一键部署必踩坑」。
const MIRROR_KEYS = ["APT_MIRROR", "NPM_REGISTRY"];
for (const rel of ["deploy/.env.production", "deploy/generate-secrets.mjs"]) {
  const text = read(rel);
  if (text === null) continue; // 模板不存在由 expectOff / 别的门禁报错
  for (const key of MIRROR_KEYS) {
    // .env.production 里键在行首；generate-secrets.mjs 里键是数组字符串元素 `"KEY=..."`，
    // 行首是引号，所以两种形态都要认。
    const present = new RegExp(`(^|["'\`])${key}=`, "m").test(text);
    if (present) passes.push(`${rel}: 含 ${key}`);
    else issues.push(`${rel} 缺少 ${key}：compose build.args 会回落官方源，国内构建卡 6+ 分钟。`);
  }
}
// .env.local 已在生产：缺键时只是告警（现状已由人工配过，不能让门禁逼改线上），
// 但模板必须齐，保证新机器不出问题。
const localEnv = read(".env.local");
if (localEnv !== null) {
  for (const key of MIRROR_KEYS) {
    if (!new RegExp(`^${key}=`, "m").test(localEnv)) {
      console.log(`  ! .env.local 未设置 ${key}（线上现状，构建时回落官方源；非阻断）`);
    }
  }
}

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

  const rootTxt = checkRootTxtLocations(nginx);
  issues.push(...rootTxt.issues);
  passes.push(...rootTxt.passes);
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
