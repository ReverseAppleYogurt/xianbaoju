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
      // 只豁免主动取消的请求；favicon 的 404 需结合来源 URL 判断，
      // 其它 404（chunk / API / 图片代理）是真实缺陷，不能被笼统吞掉。
      if (/ERR_ABORTED/.test(text)) return;
      if (/404/.test(text)) {
        const url = msg.location().url ?? "";
        if (/favicon\.ico/.test(url)) return;
      }
      errors.push(`console: ${text}`);
    });

    await use(errors);

    expect(errors, `浏览器控制台报错：\n${errors.join("\n")}`).toEqual([]);
  },
});

export { expect };
