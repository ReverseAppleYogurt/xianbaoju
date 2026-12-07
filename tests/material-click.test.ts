import test, { mock } from "node:test";
import assert from "node:assert/strict";

import { trackMaterialClick } from "../src/lib/material-click.ts";
import type { MaterialClickDeps } from "../src/lib/material-click.ts";
import type { StatRecord } from "../src/lib/stat.ts";

function makeReq(): { headers: Headers; url: string } {
  const headers = new Headers({
    "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    referer: "https://www.google.com/search?q=test",
  });
  return { headers, url: "https://xianbaoju.com/link/abc" };
}

type StatCall = { event: StatRecord; ip?: string };

function makeBaseDeps(calls: StatCall[]): Partial<MaterialClickDeps> {
  return {
    recordStat: async (event, ip) => {
      calls.push({ event, ip });
    },
    clientIpFromHeaders: () => "203.0.113.10",
    classifyTraffic: () => ({ sourceType: "utm", source: "unit-test" }),
    makeVisitorKey: () => "visitor-key",
    todayStamp: () => "2026-12-07 10:00:00",
  };
}

test("injected recordStat receives the ui_click attribution event", async () => {
  const calls: StatCall[] = [];
  const deps = { ...makeBaseDeps(calls), isExcludedStatIp: () => false };

  await trackMaterialClick({ category: "baby", req: makeReq(), deps });

  assert.equal(calls.length, 1, "recordStat must be called exactly once");
  const { event, ip } = calls[0];
  assert.equal(event.kind, "ui_click");
  assert.equal(event.targetType, "link");
  assert.equal(event.targetId, 0);
  assert.equal(event.path, "/link");
  assert.equal(event.channelSlug, "baby");
  assert.equal(event.extra, JSON.stringify({ feature: "tb-material", category: "baby" }));
  assert.equal(event.sourceType, "utm");
  assert.equal(event.source, "unit-test");
  assert.equal(event.visitorKey, "visitor-key");
  assert.equal(ip, "203.0.113.10");
});

test("non-whitelisted category degrades to empty instead of being persisted", async () => {
  const calls: StatCall[] = [];
  const deps = { ...makeBaseDeps(calls), isExcludedStatIp: () => false };

  await trackMaterialClick({ category: "../evil", req: makeReq(), deps });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].event.channelSlug, "");
  assert.equal(calls[0].event.extra, JSON.stringify({ feature: "tb-material", category: "" }));
});

test("excluded IP skips recordStat and never throws", async () => {
  const calls: StatCall[] = [];
  const deps = {
    ...makeBaseDeps(calls),
    // 用真实 isExcludedStatIp：local 是 clientIpFromHeaders 的未受信回退值。
    clientIpFromHeaders: () => "local",
  };

  await assert.doesNotReject(trackMaterialClick({ category: "food", req: makeReq(), deps }));
  assert.equal(calls.length, 0, "excluded sources must not reach recordStat");
});

test("recordStat throwing is warned and never propagated to the caller", async () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    const deps: Partial<MaterialClickDeps> = {
      ...makeBaseDeps([]),
      isExcludedStatIp: () => false,
      recordStat: async () => {
        throw new Error("db down");
      },
    };
    await assert.doesNotReject(trackMaterialClick({ category: "food", req: makeReq(), deps }));
    assert.equal(warn.mock.calls.length, 1);
  } finally {
    warn.mock.restore();
  }
});
