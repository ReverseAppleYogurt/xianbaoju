/**
 * affiliate-backfill.mjs 的测试替身入口：只替换联盟转链函数，脚本其余逻辑（候选 SQL、
 * 归一化判重、写库）全部原样执行。由测试进程用 --experimental-test-module-mocks 启动。
 */
import { mock } from "node:test";

const results = JSON.parse(process.env.MOCK_AFFILIATE_RESULTS ?? "[]");
mock.module("../../src/lib/affiliate.ts", {
  namedExports: {
    convertAffiliateLinks: async () => results,
  },
});

await import("../../scripts/affiliate-backfill.mjs");
