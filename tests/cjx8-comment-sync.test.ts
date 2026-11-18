import { test, before, mock } from "node:test";
import assert from "node:assert/strict";
import dnsPromises from "node:dns/promises";
import { register } from "node:module";
import { isCjx8PostUrl } from "../src/lib/cjx8-comments.ts";

// src/ 内部 import 不带扩展名（Next 用 bundler 解析），测试进程补 .ts 解析钩子。
// fetchCjx8Comments 会拉起 upstream-comments -> db 链，必须在动态 import 前注册。
register("./support/loader.mjs", import.meta.url);

type SyncModule = typeof import("../src/lib/cjx8-comment-sync.ts");
let fetchCjx8Comments: SyncModule["fetchCjx8Comments"];

before(async () => {
  const mod = await import("../src/lib/cjx8-comment-sync.ts");
  fetchCjx8Comments = mod.fetchCjx8Comments;
});

/** 只认帖子页：避免把用户可控的 source_url 变成任意请求入口（SSRF 面） */
test("cjx8 评论同步：只认 /post/<digits> 的帖子页", () => {
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/2187903"), true);
  assert.equal(isCjx8PostUrl("https://www.cjx8.com/post/2187903"), true);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/2187903?from=list"), true);
  assert.equal(isCjx8PostUrl("  https://cjx8.com/post/2187903  "), true);
});

test("cjx8 评论同步：非帖子页与仿冒域名一律拒绝", () => {
  assert.equal(isCjx8PostUrl(""), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com/post/abc"), false);
  assert.equal(isCjx8PostUrl("https://cjx8.com.evil.com/post/1"), false);
  assert.equal(isCjx8PostUrl("https://evil.com/post/1"), false);
  assert.equal(isCjx8PostUrl("javascript:alert(1)"), false);
});

/** mock DNS 把入口域名解析到公网，避免单测依赖真实网络；只影响本进程内该测试 */
function withPublicDns<T>(fn: () => Promise<T>): Promise<T> {
  const savedAllow = process.env.ALLOW_PRIVATE_SOURCES;
  delete process.env.ALLOW_PRIVATE_SOURCES;
  const lookup = mock.method(dnsPromises, "lookup", ((host: string) =>
    Promise.resolve([
      { address: host === "rebind" ? "127.0.0.1" : "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  return fn().finally(() => {
    lookup.mock.restore();
    if (savedAllow === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = savedAllow;
  });
}

type FetchCall = { url: string; init?: RequestInit };
function stubFetch(
  handler: (url: string, init?: RequestInit) => Response,
  calls?: FetchCall[]
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls?.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
}

test("cjx8 评论同步：302 到内网地址必须被拒（不发出第二跳，且用 manual 模式）", async () => {
  await withPublicDns(async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = stubFetch(
      () =>
        // 第一跳就 302 到云元数据地址；manual 模式下必须在这里拦住，绝不能 follow
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
      calls
    );
    await assert.rejects(
      () => fetchCjx8Comments("https://cjx8.com/post/2187903", undefined, fetchImpl),
      /内网|元数据|拒绝/
    );
    assert.equal(calls.length, 1, "内网重定向不得发出第二次请求");
    assert.equal(calls[0].init?.redirect, "manual", "必须显式关闭底层自动跟随");
  });
});

test("cjx8 评论同步：重定向目标 DNS 解析到内网必须被拒（DNS rebinding）", async () => {
  // 目标 host 是 cjx8.com 形态（过 isCjx8Host），但 DNS 解析到 127.0.0.1 —— 字符串层
  // 看不出来，必须靠 assertPublicUrlDeep 的解析复查拦下，且不得发出对该地址的二跳请求。
  const savedAllow = process.env.ALLOW_PRIVATE_SOURCES;
  delete process.env.ALLOW_PRIVATE_SOURCES;
  // 入口 www.cjx8.com 解析到公网（正常通过），重定向目标 cjx8.com 解析到内网（必须拦）。
  const lookup = mock.method(dnsPromises, "lookup", ((host: string) =>
    Promise.resolve([
      { address: host === "cjx8.com" ? "127.0.0.1" : "93.184.216.34", family: 4 },
    ])) as unknown as typeof dnsPromises.lookup);
  try {
    const calls: FetchCall[] = [];
    const fetchImpl = stubFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://cjx8.com/post/9999999" },
        }),
      calls
    );
    await assert.rejects(
      () => fetchCjx8Comments("https://www.cjx8.com/post/2187903", undefined, fetchImpl),
      /内网|私有|地址|SSRF|拒绝/
    );
    assert.equal(calls.length, 1, "DNS 解析到内网的同域重定向不得发出第二跳");
  } finally {
    lookup.mock.restore();
    if (savedAllow === undefined) delete process.env.ALLOW_PRIVATE_SOURCES;
    else process.env.ALLOW_PRIVATE_SOURCES = savedAllow;
  }
});

test("cjx8 评论同步：302 到非 cjx8 域名必须被拒", async () => {
  await withPublicDns(async () => {
    const fetchImpl = stubFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.com/post/1" },
        })
    );
    await assert.rejects(
      () => fetchCjx8Comments("https://cjx8.com/post/2187903", undefined, fetchImpl),
      /跨域|非 cjx8/
    );
  });
});

test("cjx8 评论同步：合法同域跳转后能解析评论", async () => {
  await withPublicDns(async () => {
    const html = `<div class="comment-item"><div class="comment-info">张三 <span class="comment-time">11-16 20:20</span></div><div class="comment-content"><p>蹲一个</p></div></div>`;
    const fetchImpl = stubFetch((url) => {
      if (url === "https://cjx8.com/post/2187903") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.cjx8.com/post/2187903" },
        });
      }
      return new Response(html, { status: 200 });
    });
    const list = await fetchCjx8Comments(
      "https://cjx8.com/post/2187903",
      "2026-11-16 20:00:00",
      fetchImpl
    );
    assert.equal(list.length, 1);
    assert.equal(list[0].content, "蹲一个");
    assert.equal(list[0].author, "张三");
  });
});

test("cjx8 评论同步：全局熔断开启时不发任何请求（含人工 backfill 路径）", async () => {
  // cjx8 投诉详情页请求后，唯一 HTTP 出口加 CJX8_DETAIL_FETCH_DISABLED 熔断；
  // 开启后实时回采与人工 backfillComments 一起失效，零请求返回空数组。
  await withPublicDns(async () => {
    const saved = process.env.CJX8_DETAIL_FETCH_DISABLED;
    process.env.CJX8_DETAIL_FETCH_DISABLED = "1";
    try {
      const calls: FetchCall[] = [];
      const fetchImpl = stubFetch(() => new Response("", { status: 200 }), calls);
      const list = await fetchCjx8Comments("https://cjx8.com/post/2187903", undefined, fetchImpl);
      assert.deepEqual(list, []);
      assert.equal(calls.length, 0, "熔断开启后不得发出任何 /post/ 请求");
    } finally {
      if (saved === undefined) delete process.env.CJX8_DETAIL_FETCH_DISABLED;
      else process.env.CJX8_DETAIL_FETCH_DISABLED = saved;
    }
  });
});
