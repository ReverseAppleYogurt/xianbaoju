import { test as base, expect } from "@playwright/test";

/**
 * 每个用例自动收集浏览器端错误，结束时断言为空。
 * 与 scripts/scan-console.mjs 互补：这里带真实交互。
 */
export const test = base.extend<{ errors: string[] }>({
  errors: async ({ page }, use) => {
    const errors: string[] = [];

    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      // favicon 与主动取消的请求不算缺陷
      if (
        /favicon\.ico|ERR_ABORTED|Failed to load resource: the server responded with a status of 404/.test(
          text
        )
      ) {
        return;
      }
      errors.push(`console: ${text}`);
    });

    await use(errors);

    expect(errors, `浏览器控制台报错：\n${errors.join("\n")}`).toEqual([]);
  },
});

export { expect };
