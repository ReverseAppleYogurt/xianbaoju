import test from "node:test";
import assert from "node:assert/strict";

import { resolveQmsgConfig, formatQmsgTitle, sendQmsgGroup } from "../src/lib/qq-notify.ts";

type SentBody = { msg?: string; group?: string };
type FetchCall = { url: string; method?: string; body: SentBody };

function stubFetch(respond: (call: FetchCall) => Response) {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const options = (init ?? {}) as { method?: string; body?: string };
    let body: SentBody = {};
    try {
      body = JSON.parse(options.body ?? "{}") as SentBody;
    } catch {
      body = {};
    }
    const call = { url: String(input), method: options.method, body };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("QMSG 配置：合法 key/群号与 https 默认端点", () => {
  assert.deepEqual(resolveQmsgConfig({ QMSG_KEY: " abc ", QMSG_GROUP: "1070858812" }), {
    key: "abc",
    group: "1070858812",
    apiBase: "https://qmsg.zendee.cn",
  });
  assert.equal(
    resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: "1070858812" })?.apiBase,
    "https://qmsg.zendee.cn"
  );
});

test("QMSG 配置：缺项、非法群号、明文 http 与带凭证的 base 一律拒绝", () => {
  assert.equal(resolveQmsgConfig({}), null);
  assert.equal(resolveQmsgConfig({ QMSG_KEY: "abc" }), null);
  assert.equal(resolveQmsgConfig({ QMSG_GROUP: "1070858812" }), null);
  for (const group of ["", "0123456789", "1234", "1234567890123", "abcdefghij"]) {
    assert.equal(resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: group }), null, group);
  }
  for (const apiBase of [
    "http://qmsg.zendee.cn",
    "https://user:pass@qmsg.zendee.cn",
    "https://qmsg.zendee.cn/?a=1",
    "https://qmsg.zendee.cn/#x",
    "not-a-url",
    "https://evil.example.com",
  ]) {
    assert.equal(
      resolveQmsgConfig({ QMSG_KEY: "abc", QMSG_GROUP: "1070858812", QMSG_API_BASE: apiBase }),
      null,
      apiBase
    );
  }
});

test("标题清洗：URL、IPv4、长数字与控制字符必须清掉，Qmsg 整条拒收这些", () => {
  assert.equal(formatQmsgTitle("好货 https://x.cn/go?a=1 19.99 元"), "好货 19.99 元");
  assert.equal(formatQmsgTitle("地址 1.2.3.4 已就绪"), "地址 已就绪");
  assert.equal(formatQmsgTitle("订单 123456789 已出"), "订单 已出");
  assert.equal(formatQmsgTitle("换行\n制表\t压缩"), "换行 制表 压缩");
  assert.equal(formatQmsgTitle(""), "");
  assert.equal(Array.from(formatQmsgTitle("好".repeat(300))).length, 200);
});

test("发送：POST JSON 的 URL/body 形状正确，success + msgId 才算成功", async () => {
  const { calls, restore } = stubFetch(() => jsonResponse({ success: true, code: 0, data: 42 }));
  try {
    const result = await sendQmsgGroup("线报局今日最划算：好货", {
      key: "my-key",
      group: "1070858812",
      apiBase: "https://qmsg.zendee.cn",
    });
    assert.deepEqual(result, { ok: true, msgId: 42 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://qmsg.zendee.cn/v3/jsend/my-key");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { msg: "线报局今日最划算：好货", group: "1070858812" });
  } finally {
    restore();
  }
});

test("发送失败：HTTP 错误、success=false、无效 msgId、非 JSON 都返回 error", async () => {
  const cases: Array<[() => Response, RegExp]> = [
    [() => jsonResponse({ success: true, data: 1 }, 500), /HTTP 500/],
    [() => jsonResponse({ success: false, code: 500, data: null }), /code=500/],
    [() => jsonResponse({ success: true, data: 0 }), /msgId/],
    [() => new Response("not json", { status: 200 }), /JSON/],
  ];
  for (const [respond, expected] of cases) {
    const { restore } = stubFetch(respond);
    try {
      const result = await sendQmsgGroup("好货", {
        key: "k",
        group: "1070858812",
        apiBase: "https://qmsg.zendee.cn",
      });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", expected);
    } finally {
      restore();
    }
  }
});

test("发送异常：错误信息脱敏，绝不回传含 key 的 URL", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("failed https://qmsg.zendee.cn/v3/jsend/SECRET_KEY");
  }) as unknown as typeof fetch;
  try {
    const result = await sendQmsgGroup("好货", {
      key: "SECRET_KEY",
      group: "1070858812",
      apiBase: "https://qmsg.zendee.cn",
    });
    assert.equal(result.ok, false);
    assert.ok(!(result.error ?? "").includes("SECRET_KEY"));
  } finally {
    globalThis.fetch = original;
  }
});
