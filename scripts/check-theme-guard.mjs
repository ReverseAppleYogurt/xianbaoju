#!/usr/bin/env node
/**
 * 主题 / 上班模式护栏（只读巡检，接在 verify 的 constraints 之后）。
 *
 * 2026-11-13 升级：从「文本存在」改为「结构 / 值」断言，并支持 `--root=<dir>`，
 * 让 scripts/check-theme-guard.negative.mjs 能用破坏后的影子仓库验证它真的会 FAIL。
 * 只读取文件、不产出放行结论；任一条 FAIL 即非零退出。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootArg = process.argv.find((a) => a.startsWith("--root="));
const ROOT = rootArg ? path.resolve(rootArg.slice("--root=".length)) : DEFAULT_ROOT;
const checks = [];
const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
};
const check = (name, ok, why) => checks.push({ name, ok: Boolean(ok), why: why || "" });
const count = (text, re) => (text.match(re) ?? []).length;

const curtain = read("src/components/work-curtain.tsx");
const route = read("src/app/api/theme/route.ts");
const css = read("src/app/globals.css");
const e2e = read("e2e/theme-robustness.spec.ts");
const themeSpec = read("e2e/theme.spec.ts");
const lib = read("src/lib/theme.ts");
const layout = read("src/app/layout.tsx");
const proxy = read("src/proxy.ts");
const admin = read("src/app/admin/(protected)/layout.tsx");
const verify = read("scripts/verify.mjs");
const spec = JSON.parse(read("docs/openapi.json") || "{}");
const switcher = read("src/components/theme-switcher.tsx");
// 只取 work-curtain 样式块，避免把后面 Responsive 段落里的同名声明算进来
const cssStart = css.indexOf(".work-curtain");
const cssEnd = css.indexOf("Responsive", Math.max(cssStart, 0));
const workCss = cssStart >= 0 && cssEnd > cssStart ? css.slice(cssStart, cssEnd) : "";

// ---- 退出入口与服务端兜底 ----
check(
  "退出控件是带 next 的服务端链接",
  /href=\{`\/api\/theme\?next=\$\{encodeURIComponent\(safe\)\}`\}/.test(curtain) &&
    /data-exit-work-mode/.test(curtain) &&
    /role="button"/.test(curtain),
  "work-curtain.tsx 缺少 href / data-exit-work-mode / role"
);
check(
  "退出链接对 next 做站内白名单",
  curtain.includes("(?!\\/)") &&
    /\.test\(next\)/.test(curtain) &&
    /encodeURIComponent\(safe\)/.test(curtain),
  "透传路径必须校验并编码，避免被构造成站外地址"
);
check("服务端兜底端点存在", route.length > 0, "src/app/api/theme/route.ts 缺失");
check(
  "端点不接受 to 参数",
  !/searchParams\.get\(\s*["']to["']\s*\)/.test(route),
  "GET 不得允许指定目标主题，否则跨站请求能静默种 work-theme"
);
check(
  "端点使用相对 Location 且只写默认主题",
  /Location:\s*next/.test(route) &&
    /cookies\.set\(\s*["']theme["']\s*,\s*["']light-theme["']/.test(route),
  "不得用 request.url 拼绝对 Location，也不得写出非默认主题"
);
check(
  "端点 no-store + force-dynamic",
  /["']no-store["']/.test(route) && /force-dynamic/.test(route)
);

// ---- 2026-11-13 产品定义：上班模式 = 正常站点外观 ----
check(
  "CSS 不再有全屏遮罩",
  workCss.length > 0 &&
    !/inset:\s*0/.test(workCss) &&
    !/background:\s*#fff/.test(workCss) &&
    !/justify-content:\s*center/.test(workCss),
  "出现 inset:0 / 白底 / 居中即回到盖住信息流的空白页"
);
check(
  "组件不再渲染假新标签页元素",
  !/fake-logo|fake-search|fake-tiles|fake-tile/.test(curtain) &&
    !/fake-logo|fake-search|fake-tiles/.test(css),
  "fake-* 是空白新标签页伪装的遗留物"
);
check(
  "标题与 favicon 不再伪装",
  !/WORK_TITLE|BLANK_ICON|MutationObserver|document\.title\s*=/.test(switcher),
  "上班模式保持正常站点外观，标签页也应保持站点标题"
);
check(
  "CSS work 真值单一 + 旧 HTML 回退恰好一次",
  /html\[data-theme="work-theme"\]/.test(css) &&
    count(css, /html:not\(\[data-theme\]\) body\.work-theme/g) === 1,
  "多来源 OR 会让退出后返回条复活；回退应只出现一次"
);
check(
  "E2E 断言站点主内容仍可见 + 返回条不铺满视口",
  /expect\(page\.locator\("main"\)\)\.toBeVisible\(\)/.test(e2e) &&
    /boundingBox\(\)/.test(e2e) &&
    /toBeLessThan\(320\)/.test(e2e),
  "必须有能抓住「空白遮罩回归」的结构断言"
);

// ---- 状态机 / 脱困覆盖 ----
check(
  "html class 与 data-theme 双写（暗黑也不依赖 body class）",
  /classList\.add\(t\)/.test(layout) &&
    /dataset\.theme\s*=\s*t/.test(layout) &&
    /html\.classList\.add\(theme\)/.test(lib) &&
    /suppressHydrationWarning/.test(layout),
  "引导脚本 / applyTheme 没有用 classList 增量同步 html 真值，或缺 suppressHydrationWarning"
);
check("applyTheme 回读校验 cookie", /readThemeCookie\(\)\s*===\s*theme/.test(lib));
check(
  "E2E 覆盖 JS 禁用与 cookie 静默失败",
  /javaScriptEnabled:\s*false/.test(e2e) && /addInitScript/.test(e2e)
);
check(
  "E2E 防假绿：断言未走服务端兜底（精确值）",
  /expect\(themeApiCalls\)\.toBe\(0\)/.test(e2e),
  "只出现变量名不算断言"
);
check(
  "E2E 覆盖 next 回跳当前页面",
  /toContain\("\/api\/theme\?next="\)/.test(e2e) && /"\/about"/.test(e2e)
);
check(
  "E2E 既有主题用例也断言主内容可见",
  /expect\(page\.locator\("main"\)\)\.toBeVisible\(\)/.test(themeSpec)
);
check("后台 layout 挂 ThemeSwitcher", /<ThemeSwitcher\s*\/>/.test(admin));
check("空格键有等价 click 路径", /data-exit-work-mode/.test(switcher) && /Space/.test(switcher));
check(
  "next 由 proxy 覆盖注入而非信任客户端",
  /requestHeaders\.set\("x-pathname",\s*pathname\)/.test(proxy) &&
    /hdr\.get\("x-pathname"\)/.test(layout) &&
    /<WorkCurtain next=\{exitNext\}/.test(layout)
);

// ---- 外循环接入 ----
check(
  "--full 纳入主题 E2E 且端口隔离",
  /theme-robustness\.spec\.ts/.test(verify) &&
    /theme\.spec\.ts/.test(verify) &&
    /E2E_PORT:\s*["']3201["']/.test(verify),
  "e2e-theme 必须独占 3201，避免与 e2e-security 抢 3200"
);
check(
  "负向用例脚本接入 verify",
  /check-theme-guard\.negative\.mjs/.test(verify),
  "结构断言必须有负向用例证明它抓得住破坏"
);
check(
  "OpenAPI 登记 /api/theme 且声明 303",
  Boolean(spec.paths?.["/api/theme"]?.get?.responses?.["303"]),
  "文档与实现不能漂移"
);

for (const c of checks) {
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok ? "" : `  <- ${c.why}`}`);
}
const failed = checks.filter((c) => !c.ok).length;
console.log(`主题护栏：${checks.length - failed}/${checks.length} 通过`);
process.exit(failed ? 1 : 0);
