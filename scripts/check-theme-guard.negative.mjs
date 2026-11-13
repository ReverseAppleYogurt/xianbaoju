#!/usr/bin/env node
/**
 * 主题护栏的负向用例：逐个破坏影子仓库里的实现，验证 check-theme-guard.mjs
 * 真的会 FAIL 并且命中的是预期的那条检查，而不是「字符串在就全绿」。
 *
 * 2026-11-13 用户批复 S5 后落地，接在 verify 的 theme-guard 之后。
 * 全程只操作 os.tmpdir() 下的临时副本，不修改仓库文件；任一变异没被抓到即非零退出。
 *
 * 注意：process.exit() 不会执行 finally，所以正常退出也必须走 exitNow() 显式清理，
 * 否则每次 verify 都会在 %TEMP% 留下 12 份源码副本（独立评审 B3）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(ROOT, "scripts", "check-theme-guard.mjs");
const FILES = [
  "src/components/work-curtain.tsx",
  "src/app/api/theme/route.ts",
  "src/app/globals.css",
  "e2e/theme-robustness.spec.ts",
  "e2e/theme.spec.ts",
  "src/lib/theme.ts",
  "src/app/layout.tsx",
  "src/proxy.ts",
  "src/app/admin/(protected)/layout.tsx",
  "scripts/verify.mjs",
  "docs/openapi.json",
  "src/components/theme-switcher.tsx",
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-theme-guard-"));
const orig = new Map();
const abs = (rel) => path.join(tmp, rel);
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  fs.rmSync(tmp, { recursive: true, force: true });
};
// process.exit 会跳过 finally，必须由这里显式清理；finally 只兜底未捕获异常。
const exitNow = (code) => {
  cleanup();
  process.exit(code);
};

try {
  for (const rel of FILES) {
    const src = path.join(ROOT, rel);
    const dst = abs(rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const text = fs.readFileSync(src, "utf8");
    fs.writeFileSync(dst, text, "utf8");
    orig.set(rel, text);
  }

  const runGuard = () =>
    spawnSync(process.execPath, [GUARD, `--root=${tmp}`], {
      encoding: "utf8",
      cwd: ROOT,
      timeout: 30_000,
    });

  const baseline = runGuard();
  if (baseline.status !== 0) {
    console.error("FAIL  影子仓库基线未通过，负向用例前提不成立");
    console.error(baseline.stdout);
    exitNow(1);
  }
  console.log("PASS  影子仓库基线全绿");

  const mutate = (rel, fn) => {
    const text = orig.get(rel);
    const changed = fn(text);
    if (changed === text) throw new Error(`变异没有生效：${rel}`);
    fs.writeFileSync(abs(rel), changed, "utf8");
  };
  const restore = (rel) => fs.writeFileSync(abs(rel), orig.get(rel), "utf8");

  // [标签, 文件, 变异函数, 预期命中的检查名]
  const cases = [
    [
      "退出控件丢失 data-exit-work-mode",
      "src/components/work-curtain.tsx",
      (t) => t.replace(/\s+data-exit-work-mode/, ""),
      "退出控件是带 next 的服务端链接",
    ],
    [
      "端点重新接受 to 参数",
      "src/app/api/theme/route.ts",
      (t) => t.replace("const next =", 'url.searchParams.get("to");\n  const next ='),
      "端点不接受 to 参数",
    ],
    [
      "CSS 恢复全屏遮罩",
      "src/app/globals.css",
      (t) => t.replace(/(\.work-curtain \{\s*display: none;)/, "$1\n  inset: 0;"),
      "CSS 不再有全屏遮罩",
    ],
    [
      "组件恢复假新标签页元素",
      "src/components/work-curtain.tsx",
      (t) =>
        t.replace(
          '<div className="work-curtain">',
          '<div className="work-curtain">\n      <div className="fake-logo">线报局</div>'
        ),
      "组件不再渲染假新标签页元素",
    ],
    [
      "标题重新伪装",
      "src/components/theme-switcher.tsx",
      (t) => t.replace("const wrap =", 'const WORK_TITLE = "新标签页";\n  const wrap ='),
      "标题与 favicon 不再伪装",
    ],
    [
      "E2E 移除防假绿精确断言",
      "e2e/theme-robustness.spec.ts",
      (t) =>
        t.replace(
          "expect(themeApiCalls).toBe(0);",
          "expect(themeApiCalls).toBeGreaterThanOrEqual(0);"
        ),
      "E2E 防假绿：断言未走服务端兜底（精确值）",
    ],
    [
      "E2E 移除返回条尺寸断言",
      "e2e/theme-robustness.spec.ts",
      (t) =>
        t.replace(
          "expect(box!.width).toBeLessThan(320);",
          "expect(box!.width).toBeGreaterThan(0);"
        ),
      "E2E 断言站点主内容仍可见 + 返回条不铺满视口",
    ],
    [
      "e2e-theme 丢失端口隔离",
      "scripts/verify.mjs",
      (t) => t.replace('E2E_PORT: "3201"', 'E2E_PORT: "3200"'),
      "--full 纳入主题 E2E 且端口隔离",
    ],
    [
      "proxy 改为透传客户端 x-pathname",
      "src/proxy.ts",
      (t) =>
        t.replace(
          'requestHeaders.set("x-pathname", pathname);',
          'requestHeaders.set("x-pathname", req.headers.get("x-pathname") ?? "/");'
        ),
      "next 由 proxy 覆盖注入而非信任客户端",
    ],
    [
      "OpenAPI 移除 /api/theme",
      "docs/openapi.json",
      (t) => t.replace('"/api/theme": {', '"/api/theme-removed": {'),
      "OpenAPI 登记 /api/theme 且声明 303",
    ],
  ];

  let failed = 0;
  for (const [label, rel, fn, expected] of cases) {
    mutate(rel, fn);
    const r = runGuard();
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const hit = out.includes(`FAIL  ${expected}`);
    const ok = r.status !== 0 && hit;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  <- exit=${r.status}，命中=${hit}`}`
    );
    if (!ok) {
      failed += 1;
      console.log(
        out
          .split("\n")
          .filter((l) => l.startsWith("FAIL"))
          .join("\n")
      );
    }
    restore(rel);
  }

  const after = runGuard();
  if (after.status !== 0) {
    console.error("FAIL  变异恢复后影子仓库未回到全绿（副本被污染）");
    failed += 1;
  } else {
    console.log("PASS  全部变异恢复后回到全绿");
  }

  console.log(`主题护栏负向用例：${cases.length - failed}/${cases.length} 被正确捕获`);
  exitNow(failed ? 1 : 0);
} finally {
  cleanup();
}
