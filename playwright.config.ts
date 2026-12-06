import { defineConfig } from "@playwright/test";
import { randomBytes } from "node:crypto";

// 测试进程与 webServer 必须共享同一组凭据：不在仓库里留固定口令。
// config 在 runner 主进程求值，Object.assign 后 worker 继承；webServer.env 再显式传一份。
const creds = {
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || randomBytes(18).toString("hex"),
  ADMIN_SECRET: process.env.ADMIN_SECRET || randomBytes(24).toString("hex"),
  WORKER_TOKEN: process.env.WORKER_TOKEN || randomBytes(24).toString("hex"),
  USER_SECRET: process.env.USER_SECRET || randomBytes(24).toString("hex"),
  IMG_PROXY_SECRET: process.env.IMG_PROXY_SECRET || randomBytes(24).toString("hex"),
  // "0" 只消启动自检告警：clientIpFromHeaders 对 "0" 仍返回 local，e2e 限流行为不变。
  TRUST_PROXY: process.env.TRUST_PROXY || "0",
};
Object.assign(process.env, creds);

const PORT = Number(process.env.E2E_PORT || 3200);
const baseURL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL,
    headless: true,
    // 本地用系统 Chrome，CI 用 Playwright 自带 Chromium（npx playwright install chromium）
    channel: process.env.CI ? undefined : "chrome",
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "desktop",
      testIgnore: [/mobile\.spec\.ts/, /visual\.spec\.ts/],
      use: { viewport: { width: 1440, height: 1000 } },
    },
    {
      name: "mobile",
      testMatch: /mobile\.spec\.ts/,
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
    {
      name: "visual",
      testMatch: /visual\.spec\.ts/,
      use: { viewport: { width: 1440, height: 1000 } },
    },
  ],
  webServer: {
    command: "node scripts/e2e-server.mjs",
    url: `${baseURL}/api/health`,
    // 本地也不复用：常驻旧服务持有的是上一次运行的凭据，会与本次随机值冲突
    reuseExistingServer: false,
    env: {
      ...creds,
      /**
       * Trusted Types 与 Next 16 / Turbopack 的 chunk 加载器不兼容：
       * 生产构建下 `script.src = <url>` 会被 `require-trusted-types-for 'script'` 拦掉，
       * 表现为客户端导航后整页落到 error boundary（「线报局暂时不可用」）。
       * 这是项目已文档化的回退开关（csp.ts 默认强制，CSP_TRUSTED_TYPES=off 只关 TT、其余 CSP 不变），
       * E2E 必须用它，否则测的是浏览器报错页而不是业务页面。
       */
      CSP_TRUSTED_TYPES: "off",
    },
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
