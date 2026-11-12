#!/usr/bin/env node
/**
 * 主题 / 上班模式护栏（只读巡检，接在 verify 的 constraints 之后）。
 * 2026-11-13 用户批复 docs/ci-suggestions.md 的主题建议单后落地。
 * 只检查仓库文本，不产出放行结论；任一条 FAIL 即非零退出。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checks = [];
const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
};
const check = (name, ok, why) => checks.push({ name, ok: Boolean(ok), why: why || "" });

const curtain = read("src/components/work-curtain.tsx");
const route = read("src/app/api/theme/route.ts");
const css = read("src/app/globals.css");
const e2e = read("e2e/theme-robustness.spec.ts");
const lib = read("src/lib/theme.ts");
const layout = read("src/app/layout.tsx");
const admin = read("src/app/admin/(protected)/layout.tsx");
const verify = read("scripts/verify.mjs");
const spec = read("docs/openapi.json");
const switcher = read("src/components/theme-switcher.tsx");

check(
  "退出控件是带 href 的真实服务端链接",
  /href="\/api\/theme/.test(curtain) && /data-exit-work-mode/.test(curtain),
  "work-curtain.tsx 缺少 href 或 data-exit-work-mode"
);
check("服务端兜底端点存在", route.length > 0, "src/app/api/theme/route.ts 缺失");
check(
  "端点不接受 to 参数",
  !/searchParams\.get\(\s*["']to["']\s*\)/.test(route),
  "GET 不得允许指定目标主题，否则跨站请求能静默种 work-theme"
);
check(
  "端点使用相对 Location",
  /Location:\s*next/.test(route),
  "不得用 request.url 拼绝对 Location"
);
check("端点 no-store + force-dynamic", /no-store/.test(route) && /force-dynamic/.test(route));
check(
  "CSS work 遮罩单一真值 + 旧 HTML 回退",
  /html\[data-theme="work-theme"\]/.test(css) &&
    /html:not\(\[data-theme\]\) body\.work-theme/.test(css),
  "遮罩选择器退回到多来源 OR 会让退出后复活"
);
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
check("E2E 防假绿：断言未走服务端兜底", /themeApiCalls/.test(e2e));
check("后台 layout 挂 ThemeSwitcher", /<ThemeSwitcher\s*\/>/.test(admin));
check("空格键有等价 click 路径", /data-exit-work-mode/.test(switcher) && /Space/.test(switcher));
check(
  "--full 纳入主题 E2E",
  /theme-robustness\.spec\.ts/.test(verify) && /theme\.spec\.ts/.test(verify),
  "verify.mjs 的 STEPS 缺少主题 E2E 步骤"
);
check("OpenAPI 登记 /api/theme", spec.includes('"/api/theme"'));

for (const c of checks) {
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok ? "" : `  <- ${c.why}`}`);
}
const failed = checks.filter((c) => !c.ok).length;
console.log(`主题护栏：${checks.length - failed}/${checks.length} 通过`);
process.exit(failed ? 1 : 0);
