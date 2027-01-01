import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  AI_ALLOW_GROUPS,
  AI_ALL_KNOWN_TOKENS,
  AI_EDGE_BLOCK_CRAWLERS,
  AI_OPT_OUT_TOKENS,
  AI_TRAINING_CRAWLERS,
  BLOCKED_PATHS,
  GEO_SEARCH_CRAWLERS,
  USELESS_BOT_TOKENS,
  buildRobots,
  policyGroupsAreDisjoint,
} from "../src/lib/seo-geo.ts";

const SITE = "https://xianbaoju.com";

/* 2026-12-27 traffic-c-robots：/feedback 抓取预算黑洞收口（纯追加断言，不放宽既有断言） */
test("robots：BLOCKED_PATHS 含 /feedback，且 * 与全部 AI_ALLOW_GROUPS 组均 disallow /feedback", () => {
  assert.ok(
    (BLOCKED_PATHS as readonly string[]).includes("/feedback"),
    "BLOCKED_PATHS 必须包含 /feedback"
  );

  const cfg = buildRobots(SITE);
  const generic = cfg.rules.find((r) => r.userAgent === "*");
  assert.ok(generic, "缺少 * 组");
  assert.ok(generic?.disallow?.includes("/feedback"), "* 组必须 disallow /feedback");
  assert.deepEqual(generic?.disallow, [...BLOCKED_PATHS]);

  for (const ua of AI_ALLOW_GROUPS) {
    const rule = cfg.rules.find((r) => r.userAgent === ua);
    assert.ok(rule, `缺少 ${ua} 放行组`);
    assert.ok(rule?.disallow?.includes("/feedback"), `${ua} 放行组必须 disallow /feedback`);
    assert.deepEqual(rule?.disallow, [...BLOCKED_PATHS], `${ua} 放行组 disallow 须与 * 组一致`);
  }
});

test("robots：AI 单一真值源计数（21/19/2/9/9/39）不变，规则总数公式仍成立", () => {
  assert.equal(AI_TRAINING_CRAWLERS.length, 21, "训练拒绝组保持 21 项");
  assert.equal(AI_EDGE_BLOCK_CRAWLERS.length, 19, "边缘硬拦截组保持 19 项");
  assert.equal(AI_OPT_OUT_TOKENS.length, 2, "opt-out token 保持 2 项");
  assert.equal(AI_ALLOW_GROUPS.length, 9, "放行组保持 9 项");
  assert.equal(GEO_SEARCH_CRAWLERS.length, 9, "GEO 搜索组保持 9 项");
  assert.equal((AI_ALL_KNOWN_TOKENS as readonly string[]).length, 39, "已知 token 总数保持 39 项");
  assert.equal(policyGroupsAreDisjoint(), true, "策略分组必须互不相交");
  assert.equal(USELESS_BOT_TOKENS.length, 24, "无用爬虫组保持 24 项");
  // 2027-01-01：公式扩为通用组 + 放行组 + 训练拒绝组 + 无用拒绝组（55 条），只增不放松。
  assert.equal(
    buildRobots(SITE).rules.length,
    1 + AI_ALLOW_GROUPS.length + AI_TRAINING_CRAWLERS.length + USELESS_BOT_TOKENS.length,
    "robots 规则总数 = 通用组 + 放行组 + 训练拒绝组 + 无用拒绝组"
  );
});

test("/feedback metadata：noindex 且 nofollow，阻止爬虫继续沿详情页链接下钻", () => {
  const source = readFileSync(
    new URL("../src/app/(site)/feedback/page.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/);
});
