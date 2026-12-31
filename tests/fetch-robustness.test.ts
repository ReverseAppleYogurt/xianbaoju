/**
 * 采集健壮性回归：
 * 1) 响应体按 charset 解码（read-text.ts）
 * 2) fetchText 有界重试与退避（fetchers.ts）
 * 3) RSS/Atom 解析增强（feed-parse.ts）
 *
 * 全程不联网：fetch 用桩注入，DNS 用 mock.method 拦截。
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import dnsPromises from "node:dns/promises";
import { register } from "node:module";

import {
  MAX_TEXT_BYTES,
  decodeTextBytes,
  detectCharset,
  readTextLimited,
} from "../src/lib/read-text.ts";
import { parseFeedItems } from "../src/lib/feed-parse.ts";

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

let fetchTextPromise: Promise<typeof import("../src/lib/fetchers.ts").fetchText> | null = null;
function getFetchText() {
  fetchTextPromise ??= import("../src/lib/fetchers.ts").then((m) => m.fetchText);
  return fetchTextPromise;
}

function concatBytes(...parts: (Uint8Array | string)[]): Uint8Array {
  const encoded = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const total = encoded.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of encoded) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/* ------------------------------ 1) charset 解码 ------------------------------ */

const GBK_ZHONGWEN = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]); // 「中文」的 GBK 字节

test("readTextLimited：GBK 响应体按 content-type charset 解码为中文", async () => {
  assert.equal(detectCharset("text/html; charset=gbk", GBK_ZHONGWEN), "gb18030");
  assert.equal(decodeTextBytes(GBK_ZHONGWEN, "text/html; charset=gbk"), "中文");

  const res = new Response(GBK_ZHONGWEN, {
    headers: { "content-type": "text/html; charset=gbk" },
  });
  assert.equal(await readTextLimited(res), "中文");

  const quoted = new Response(GBK_ZHONGWEN, {
    headers: { "content-type": 'text/html; charset="GB2312"' },
  });
  assert.equal(await readTextLimited(quoted), "中文");
});

test("字符集探测：meta charset / http-equiv / XML 声明与 BOM 均生效", () => {
  const metaBytes = concatBytes(
    '<html><head><meta charset="gb2312"></head><body>',
    GBK_ZHONGWEN,
    "</body></html>"
  );
  assert.equal(detectCharset(null, metaBytes), "gb18030");
  assert.ok(decodeTextBytes(metaBytes, null).includes("中文"));

  const httpEquiv = concatBytes(
    '<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head><body>',
    GBK_ZHONGWEN,
    "</body></html>"
  );
  assert.equal(detectCharset(null, httpEquiv), "gb18030");
  assert.ok(decodeTextBytes(httpEquiv, "text/html").includes("中文"));

  const xml = concatBytes(
    '<?xml version="1.0" encoding="GBK"?><rss><channel><title>',
    GBK_ZHONGWEN,
    "</title></channel></rss>"
  );
  assert.equal(detectCharset(null, xml), "gb18030");
  assert.ok(decodeTextBytes(xml, null).includes("中文"));

  // UTF-8 BOM 被剥掉，正文保持
  const utf8Bom = concatBytes(Uint8Array.from([0xef, 0xbb, 0xbf]), "中文");
  assert.equal(detectCharset(null, utf8Bom), "utf-8");
  assert.equal(decodeTextBytes(utf8Bom, null), "中文");

  // UTF-16LE / UTF-16BE BOM
  const utf16le = Uint8Array.from([0xff, 0xfe, 0x2d, 0x4e, 0x87, 0x65]);
  assert.equal(detectCharset(null, utf16le), "utf-16le");
  assert.equal(decodeTextBytes(utf16le, null), "中文");

  const utf16be = Uint8Array.from([0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87]);
  assert.equal(detectCharset(null, utf16be), "utf-16be");
  assert.equal(decodeTextBytes(utf16be, null), "中文");

  // 无任何声明时默认 UTF-8
  const plain = new TextEncoder().encode("中文");
  assert.equal(detectCharset(null, plain), "utf-8");
  assert.equal(decodeTextBytes(plain, null), "中文");
  assert.equal(decodeTextBytes(plain, "text/plain"), "中文");
});

test("字符集探测：非法 charset 回退 utf-8 不抛错，空 body 返回空串", () => {
  const utf8 = new TextEncoder().encode("中文");
  assert.equal(detectCharset('text/html; charset="x-unknown"', utf8), "utf-8");
  assert.equal(decodeTextBytes(utf8, 'text/html; charset="x-unknown"'), "中文");
  assert.equal(decodeTextBytes(new Uint8Array(0), "text/html; charset=gbk"), "");
});

test("readTextLimited：2MB 超限仍抛固定错误，空响应返回空串", async () => {
  const big = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_TEXT_BYTES + 1));
        controller.close();
      },
    })
  );
  await assert.rejects(() => readTextLimited(big), /响应体超过 2MB，已中止/);

  // 分块累计超限同样触发
  const chunked = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_TEXT_BYTES));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    })
  );
  await assert.rejects(() => readTextLimited(chunked), /响应体超过 2MB，已中止/);

  assert.equal(await readTextLimited(new Response(null)), "");
  assert.equal(
    await readTextLimited(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        })
      )
    ),
    ""
  );

  // 无流桩回退：res.text() + 2MB 检查保持原语义
  const noBody = {
    body: null,
    headers: new Headers(),
    text: async () => "x".repeat(MAX_TEXT_BYTES + 1),
  } as unknown as Response;
  await assert.rejects(() => readTextLimited(noBody), /响应体超过 2MB，已中止/);

  const noBodyOk = {
    body: null,
    headers: new Headers(),
    text: async () => "ok",
  } as unknown as Response;
  assert.equal(await readTextLimited(noBodyOk), "ok");

  // 无流但提供字节时同样按探测解码（不允许把 bytes 当 UTF-8 乱码）
  const bytesOnly = {
    body: null,
    headers: new Headers({ "content-type": "text/html; charset=gbk" }),
    text: async () => "should-not-be-used",
    arrayBuffer: async () =>
      GBK_ZHONGWEN.buffer.slice(
        GBK_ZHONGWEN.byteOffset,
        GBK_ZHONGWEN.byteOffset + GBK_ZHONGWEN.byteLength
      ),
  } as unknown as Response;
  assert.equal(await readTextLimited(bytesOnly), "中文");
});

/* ------------------------------ 2) fetchText 重试 ------------------------------ */

/** 公网 IP 字面量：assertPublicUrlDeep 见到 IP 直接放行，不发真实 DNS 请求 */
const PUBLIC_URL = "https://93.184.216.34/feed";

type StubCall = { url: string; redirect?: RequestRedirect; headers?: HeadersInit };

function responseStub(handler: (call: StubCall, index: number) => Response | Promise<Response>): {
  stub: typeof fetch;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: StubCall = { url: String(input), redirect: init?.redirect, headers: init?.headers };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { stub, calls };
}

test("fetchText：503→503→200 共 3 次尝试并线性退避", async () => {
  const fetchText = await getFetchText();
  const waits: number[] = [];
  const { stub, calls } = responseStub((_call, index) =>
    index < 2 ? new Response("busy", { status: 503 }) : new Response("ok", { status: 200 })
  );
  const text = await fetchText(PUBLIC_URL, stub, undefined, {
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(text, "ok");
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [300, 600]);
  assert.ok(
    calls.every((call) => call.redirect === "manual"),
    "每次尝试都必须走 redirect:manual 逐跳复查"
  );
});

test("fetchText：504→200 会重试（Validator 补测：504 在重试状态集内）", async () => {
  const fetchText = await getFetchText();
  const waits: number[] = [];
  const { stub, calls } = responseStub((_call, index) =>
    index === 0
      ? new Response("gateway timeout", { status: 504 })
      : new Response("ok", { status: 200 })
  );
  const text = await fetchText(PUBLIC_URL, stub, undefined, {
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(text, "ok");
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [300]);
});

test("fetchText：403 等非瞬态 4xx 不重试", async () => {
  const fetchText = await getFetchText();
  for (const status of [400, 401, 403, 404]) {
    const waits: number[] = [];
    const { stub, calls } = responseStub(() => new Response("denied", { status }));
    await assert.rejects(
      fetchText(PUBLIC_URL, stub, undefined, {
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
      new RegExp(`HTTP ${status}`)
    );
    assert.equal(calls.length, 1, `HTTP ${status} 不应重试`);
    assert.equal(waits.length, 0);
  }
});

test("fetchText：网络 TypeError / TimeoutError 会重试，耗尽后抛最后错误", async () => {
  const fetchText = await getFetchText();

  let waits: number[] = [];
  const flaky = responseStub((_call, index) => {
    if (index === 0) throw new TypeError("fetch failed");
    return new Response("ok", { status: 200 });
  });
  assert.equal(
    await fetchText(PUBLIC_URL, flaky.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(flaky.calls.length, 2);
  assert.deepEqual(waits, [300]);

  waits = [];
  const timeout = responseStub((_call, index) => {
    if (index === 0)
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return new Response("ok", { status: 200 });
  });
  assert.equal(
    await fetchText(PUBLIC_URL, timeout.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(timeout.calls.length, 2);
  assert.deepEqual(waits, [300]);

  waits = [];
  const down = responseStub(() => {
    throw new TypeError("network down");
  });
  await assert.rejects(
    fetchText(PUBLIC_URL, down.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    /network down/
  );
  assert.equal(down.calls.length, 3, "默认 retries=2 → 最多 3 次尝试");
  assert.deepEqual(waits, [300, 600]);
});

test("fetchText：Retry-After 优先且封顶 2s，非数字忽略", async () => {
  const fetchText = await getFetchText();

  // Retry-After: 0 → 立即重试（等待 0ms）
  let waits: number[] = [];
  const zero = responseStub((_call, index) =>
    index === 0
      ? new Response("slow", { status: 429, headers: { "retry-after": "0" } })
      : new Response("ok", { status: 200 })
  );
  assert.equal(
    await fetchText(PUBLIC_URL, zero.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(zero.calls.length, 2);
  assert.deepEqual(waits, [0]);

  // 秒数再大也封顶 2s
  waits = [];
  const capped = responseStub((_call, index) =>
    index === 0
      ? new Response("slow", { status: 429, headers: { "retry-after": "30" } })
      : new Response("ok", { status: 200 })
  );
  assert.equal(
    await fetchText(PUBLIC_URL, capped.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(capped.calls.length, 2);
  assert.deepEqual(waits, [2000]);

  // 非数字（HTTP-date 等）忽略，回落默认退避
  waits = [];
  const nonNumeric = responseStub((_call, index) =>
    index === 0
      ? new Response("slow", {
          status: 503,
          headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" },
        })
      : new Response("ok", { status: 200 })
  );
  assert.equal(
    await fetchText(PUBLIC_URL, nonNumeric.stub, undefined, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(nonNumeric.calls.length, 2);
  assert.deepEqual(waits, [300]);
});

test("fetchText：retries / retryDelayMs 可配置，retries=0 只尝试一次", async () => {
  const fetchText = await getFetchText();

  const noRetry = responseStub(() => new Response("busy", { status: 502 }));
  const noRetryWaits: number[] = [];
  await assert.rejects(
    fetchText(PUBLIC_URL, noRetry.stub, undefined, {
      retries: 0,
      sleep: async (ms) => {
        noRetryWaits.push(ms);
      },
    }),
    /HTTP 502/
  );
  assert.equal(noRetry.calls.length, 1);
  assert.equal(noRetryWaits.length, 0);

  const custom = responseStub((_call, index) =>
    index < 2 ? new Response("busy", { status: 500 }) : new Response("ok", { status: 200 })
  );
  const customWaits: number[] = [];
  assert.equal(
    await fetchText(PUBLIC_URL, custom.stub, undefined, {
      retries: 2,
      retryDelayMs: 50,
      sleep: async (ms) => {
        customWaits.push(ms);
      },
    }),
    "ok"
  );
  assert.equal(custom.calls.length, 3);
  assert.deepEqual(customWaits, [50, 100]);
});

test("fetchText：响应体超 2MB 与重定向失败一律不重试", async () => {
  const fetchText = await getFetchText();

  const bigWaits: number[] = [];
  const big = responseStub(() => new Response(new Uint8Array(MAX_TEXT_BYTES + 1), { status: 200 }));
  await assert.rejects(
    fetchText(PUBLIC_URL, big.stub, undefined, {
      sleep: async (ms) => {
        bigWaits.push(ms);
      },
    }),
    /响应体超过 2MB，已中止/
  );
  assert.equal(big.calls.length, 1, "超限响应体不得重试");
  assert.equal(bigWaits.length, 0);

  const redirectWaits: number[] = [];
  const noLocation = responseStub(() => new Response(null, { status: 302 }));
  await assert.rejects(
    fetchText(PUBLIC_URL, noLocation.stub, undefined, {
      sleep: async (ms) => {
        redirectWaits.push(ms);
      },
    }),
    /缺少 Location/
  );
  assert.equal(noLocation.calls.length, 1, "重定向失败不得重试");
  assert.equal(redirectWaits.length, 0);
});

test("fetchText：逐跳手动重定向且 Cookie 只发同源", async () => {
  const fetchText = await getFetchText();
  const calls: { url: string; cookie?: string; redirect?: RequestRedirect }[] = [];
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, cookie: headers.get("cookie") ?? undefined, redirect: init?.redirect });
    if (url === PUBLIC_URL) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.216.34/final" },
      });
    }
    if (url === "https://93.184.216.34/final") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.216.35/other-origin" },
      });
    }
    return new Response("done", { status: 200 });
  }) as typeof fetch;

  const text = await fetchText(PUBLIC_URL, stub, { Cookie: "sid=1" }, { sleep: async () => {} });
  assert.equal(text, "done");
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.cookie, "sid=1");
  assert.equal(calls[1]?.cookie, "sid=1", "同源跳转仍带 Cookie");
  assert.equal(calls[2]?.cookie, undefined, "跨域跳转不得泄露 Cookie");
  assert.ok(calls.every((call) => call.redirect === "manual"));
});

test("fetchText：302 到 DNS rebinding 域名逐跳拦下且只调用 1 次", async () => {
  const fetchText = await getFetchText();
  const savedAllow = process.env.ALLOW_PRIVATE_SOURCES;
  delete process.env.ALLOW_PRIVATE_SOURCES;
  const lookup = mock.method(dnsPromises, "lookup", ((host: string) =>
    Promise.resolve([
      { address: host.startsWith("rebind") ? "127.0.0.1" : "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  try {
    const waits: number[] = [];
    const { stub, calls } = responseStub(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://rebind.example.test/admin" },
        })
    );
    await assert.rejects(
      fetchText("https://safe.example.test/start", stub, undefined, {
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
      /域名解析到内网地址/
    );
    assert.equal(calls.length, 1, "拦下重定向后不能再向内网发第二次请求，也不能重试");
    assert.equal(calls[0]?.redirect, "manual", "必须关闭 fetch 的自动跟随重定向");
    assert.equal(waits.length, 0);
  } finally {
    lookup.mock.restore();
    if (savedAllow === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = savedAllow;
  }
});

/* ------------------------------ 3) RSS / Atom 解析 ------------------------------ */

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>测试源</title>
    <item>
      <title>京东抽纸 到手9.9元</title>
      <link>https://example.com/deal/1</link>
      <guid isPermaLink="false">urn:uuid:1234</guid>
      <pubDate>Tue, 10 Jun 2025 04:00:00 GMT</pubDate>
      <dc:creator><![CDATA[<b>线报君</b>]]></dc:creator>
      <description><![CDATA[短摘要：抽纸好价]]></description>
      <content:encoded><![CDATA[<p>长正文：京东维达抽纸整箱装，领券后到手 9.9 元，叠加 PLUS 更便宜。</p><img src="/img/1.jpg">]]></content:encoded>
    </item>
    <item>
      <title>无日期条目</title>
      <link>https://example.com/deal/2</link>
    </item>
    <item>
      <title>guid 回退</title>
      <guid>https://example.com/from-guid</guid>
    </item>
    <item>
      <title>非法 guid</title>
      <guid>urn:uuid:abcd</guid>
    </item>
    <item>
      <title>非法日期</title>
      <link>https://example.com/deal/3</link>
      <pubDate>not-a-date</pubDate>
    </item>
    <item>
      <title>未来日期</title>
      <link>https://example.com/deal/4</link>
      <pubDate>Fri, 01 Jan 2099 00:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

test("parseFeedItems：RSS2.0 pubDate + dc:creator + content:encoded 长正文字段完整", () => {
  const items = parseFeedItems(RSS_XML);
  assert.equal(items.length, 6);

  const first = items[0];
  assert.equal(first.title, "京东抽纸 到手9.9元");
  assert.equal(first.url, "https://example.com/deal/1");
  assert.equal(first.author, "线报君", "dc:creator 去 HTML 标签后保留文本");
  assert.equal(first.publishedAt, "2025-06-10 12:00:00", "RFC822 GMT → 固定 +08");
  assert.ok(first.description.includes("长正文"), "content:encoded 更长时应取全文正文");
  assert.ok(first.description.includes("<img"), "保留原始 HTML 结构供配图/转链提取");

  const noDate = items[1];
  assert.equal(noDate.url, "https://example.com/deal/2");
  assert.equal(noDate.publishedAt, undefined);
  assert.equal(noDate.author, undefined);

  assert.equal(items[2].url, "https://example.com/from-guid", "guid 是 http(s) 时可回退");
  assert.equal(items[3].url, "", "guid 非 http(s)（urn:uuid:）不得当 URL");
  assert.equal(items[4].publishedAt, undefined, "非法日期返回 undefined");
  assert.equal(items[5].publishedAt, undefined, "未来超过 1 天的日期返回 undefined");
});

test("parseFeedItems：description 比 content:encoded 更长时保留长摘要全文", () => {
  const longSummary = "摘".repeat(60);
  const xml = `<rss><channel><item>
    <title>长摘要</title>
    <link>https://example.com/long</link>
    <description><![CDATA[${longSummary}]]></description>
    <content:encoded><![CDATA[<p>短</p>]]></content:encoded>
  </item></channel></rss>`;
  const [item] = parseFeedItems(xml);
  assert.equal(item.description, longSummary);
  assert.equal(item.publishedAt, undefined);
});

const ATOM_XML = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom 测试源</title>
  <entry>
    <title>少数派好价</title>
    <link rel="self" href="https://sspai.com/feed/self"/>
    <link rel="alternate" href="https://sspai.com/post/123"/>
    <id>urn:uuid:9999</id>
    <published>2025-06-10T04:00:00Z</published>
    <updated>2025-06-11T04:00:00Z</updated>
    <author><name>少数派编辑部</name></author>
    <summary>短摘要</summary>
    <content type="html">&lt;p&gt;Atom 正文内容更完整一些&lt;/p&gt;</content>
  </entry>
  <entry>
    <title>仅 updated</title>
    <link href="https://example.com/atom/2"/>
    <id>urn:uuid:8888</id>
    <updated>2025-06-09T16:30:00Z</updated>
  </entry>
  <entry>
    <title>无 link 仅 id</title>
    <id>urn:uuid:7777</id>
  </entry>
</feed>`;

test("parseFeedItems：Atom link@href rel=alternate、updated、author.name、id urn", () => {
  const items = parseFeedItems(ATOM_XML);
  assert.equal(items.length, 3);

  const first = items[0];
  assert.equal(first.title, "少数派好价");
  assert.equal(first.url, "https://sspai.com/post/123", "优先 rel=alternate 的 href");
  assert.equal(first.author, "少数派编辑部");
  assert.equal(first.publishedAt, "2025-06-10 12:00:00", "published 优先于 updated，且 +08 输出");
  assert.ok(first.description.includes("Atom 正文内容更完整一些"));

  const second = items[1];
  assert.equal(second.url, "https://example.com/atom/2", "无 rel 时取首个 @_href");
  assert.equal(second.publishedAt, "2025-06-10 00:30:00", "仅 updated 也可用");
  assert.equal(second.author, undefined);

  const third = items[2];
  assert.equal(third.url, "", "无有效 http(s) link 且 id 是 urn 时 url 为空串");
  assert.equal(third.publishedAt, undefined);
});

test("parseFeedItems：无时区 ISO 串按北京时间解释，手工拼接 +08 格式", () => {
  const xml = `<rss><channel><item>
    <title>无时区</title>
    <link>https://example.com/tz</link>
    <pubDate>2025-06-10T04:00:00</pubDate>
  </item></channel></rss>`;
  assert.equal(parseFeedItems(xml)[0]?.publishedAt, "2025-06-10 04:00:00");
});
