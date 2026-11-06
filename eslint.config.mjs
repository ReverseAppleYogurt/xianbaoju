import next from "eslint-config-next";
import nextTs from "eslint-config-next/typescript";

const config = [
  {
    ignores: [
      ".next/**",
      ".next.bak/**",
      "node_modules/**",
      "data/**",
      "scraped/**",
      "public/sw.js",
      "next-env.d.ts",
    ],
  },
  ...next,
  ...nextTs,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
  {
    // Playwright 的 fixture 回调参数就叫 use，不是 React Hook
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    rules: { "react-hooks/rules-of-hooks": "off" },
  },
];

export default config;
