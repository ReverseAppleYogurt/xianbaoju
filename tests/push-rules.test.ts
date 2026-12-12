/**
 * 用户级推送规则匹配的回归测试。
 *
 * 只测纯函数，不碰网络与数据库：这里的判定直接决定「一条线报推不推给一台设备」，
 * 错一次就是全量误推或全量静默，必须能在不启动服务的情况下回归。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  isPushRuleKind,
  matchesPushRule,
  normalizeKeyword,
  shouldNotify,
  type PushRule,
  type PushTarget,
} from "../src/lib/push-rules.ts";

function rule(partial: Partial<PushRule>): PushRule {
  return {
    id: 1,
    user_id: 1,
    kind: "keyword",
    value: "",
    min_price: null,
    enabled: 1,
    created_at: "2026-11-09T00:00:00.000Z",
    ...partial,
  };
}

function target(partial: Partial<PushTarget> = {}): PushTarget {
  return { title: "京东 显卡 好价", channel_slug: "shuma", price: 1999, ...partial };
}

test("没有任何规则时继续收全站（升级兼容）", () => {
  assert.equal(shouldNotify([], target()), true);
});

test("频道规则只命中对应 slug", () => {
  const r = rule({ kind: "channel", value: "shuma" });
  assert.equal(matchesPushRule(r, target()), true);
  assert.equal(matchesPushRule(r, target({ channel_slug: "muying" })), false);
});

test("频道规则的空值不能变成通配符", () => {
  const r = rule({ kind: "channel", value: "" });
  assert.equal(matchesPushRule(r, target({ channel_slug: "" })), false);
});

test("关键词规则忽略大小写与首尾空白", () => {
  const r = rule({ kind: "keyword", value: "  GPU " });
  assert.equal(matchesPushRule(r, target({ title: "rtx 5090 gpu 到货" })), true);
  assert.equal(matchesPushRule(r, target({ title: "内存条好价" })), false);
});

test("最低价：无价格不命中，低于门槛不命中，等于门槛命中", () => {
  const r = rule({ kind: "all", value: "", min_price: 500 });
  assert.equal(matchesPushRule(r, target({ price: null })), false);
  assert.equal(matchesPushRule(r, target({ price: 499.99 })), false);
  assert.equal(matchesPushRule(r, target({ price: 500 })), true);
});

test("价格为 0 时仍按门槛判定，不被当作缺失", () => {
  const r = rule({ kind: "all", value: "", min_price: 100 });
  assert.equal(matchesPushRule(r, target({ price: 0 })), false);
});

test("停用的规则不参与命中", () => {
  const r = rule({ kind: "all", value: "", enabled: 0 });
  assert.equal(matchesPushRule(r, target()), false);
  assert.equal(shouldNotify([r], target()), false);
});

test("多条规则是或关系，命中任意一条即推送", () => {
  const rules = [
    rule({ id: 1, kind: "channel", value: "muying" }),
    rule({ id: 2, kind: "keyword", value: "显卡" }),
  ];
  assert.equal(shouldNotify(rules, target()), true);
});

test("未知规则类型不会误推", () => {
  const r = rule({ kind: "whatever", value: "shuma" });
  assert.equal(matchesPushRule(r, target()), false);
});

test("normalizeKeyword 去掉外链、压缩空白并截断", () => {
  assert.equal(normalizeKeyword("  https://x.com/a  显卡\n好价 "), "显卡 好价");
  assert.equal(normalizeKeyword("a".repeat(50)).length, 30);
  assert.equal(normalizeKeyword("   "), "");
});

test("isPushRuleKind 只接受三种已知类型", () => {
  assert.equal(isPushRuleKind("all"), true);
  assert.equal(isPushRuleKind("channel"), true);
  assert.equal(isPushRuleKind("keyword"), true);
  assert.equal(isPushRuleKind("email"), false);
});

function readSource(relativePath: string): string {
  return fs.readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

test("频道页订阅/取消写规则后必须失效 push 规则缓存", () => {
  const source = readSource("../src/app/(site)/settings/notify/actions.ts");
  const action = source.match(
    /export async function toggleChannelSubscribeAction\([\s\S]*?\n\}/
  )?.[0];
  assert.ok(action, "必须能定位 toggleChannelSubscribeAction 源码");

  const deleteAt = action.indexOf("await deletePushRule(");
  assert.ok(deleteAt >= 0, "取消订阅分支必须写库");
  const deleteEnd = action.indexOf(";", deleteAt);
  assert.ok(deleteEnd > deleteAt, "deletePushRule 调用必须完整");
  const elseAt = action.indexOf("} else {", deleteAt);
  assert.ok(elseAt > deleteEnd, "必须能定位 if/else 分支边界");
  assert.match(
    action.slice(deleteEnd + 1, elseAt),
    /invalidatePushRulesCache\(\)\s*;/,
    "取消订阅后必须失效 push 规则缓存，否则 5s 内 webpush 仍按旧规则判定"
  );

  const addAt = action.indexOf("await addPushRule(");
  assert.ok(addAt > elseAt, "订阅分支必须写库");
  const addEnd = action.indexOf(";", addAt);
  assert.ok(addEnd > addAt, "addPushRule 调用必须完整");
  assert.match(
    action.slice(addEnd + 1),
    /invalidatePushRulesCache\(\)\s*;/,
    "新增订阅后必须失效 push 规则缓存，否则 5s 内 webpush 仍按旧规则判定"
  );
});

test("SSE 全局名额检查不得与 subscribe 跨 await 竞争", () => {
  const source = readSource("../src/app/api/feed/stream/route.ts");
  const ipAt = source.indexOf("await clientIp()");
  assert.ok(ipAt >= 0, "必须能定位 clientIp 的 await");

  const globalAt = source.indexOf("if (subscriberCount() >= MAX_CLIENTS)");
  assert.ok(globalAt >= 0, "必须保留全局名额检查");
  assert.ok(
    globalAt > ipAt,
    "全局 check 必须在 await clientIp() 之后，避免并发 GET 在 await 期间同时通过名额检查"
  );

  const perIpAt = source.indexOf("if (scoped && (counts.get(ip) ?? 0) >= MAX_PER_IP)");
  assert.ok(perIpAt > globalAt, "全局 check 必须在 per-IP check+set 之前");
  const subscribeAt = source.indexOf("unsubscribe = subscribe(", globalAt);
  assert.ok(subscribeAt > globalAt, "必须能定位 start 内订阅调用");
  assert.ok(
    !/\bawait\b/.test(source.slice(globalAt, subscribeAt)),
    "全局 check 到 subscribe 之间不得再出现 await"
  );
});
