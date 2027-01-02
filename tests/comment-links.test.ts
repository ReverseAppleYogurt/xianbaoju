import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import Database from "better-sqlite3";

import {
  COMMENT_LINK_PLACEHOLDER,
  countCommentLinkSlots,
  extractCommentUrls,
  prepareSiteComment,
  trimCommentUrl,
} from "../src/lib/comment-links.ts";
import { renderCommentContent } from "../src/lib/comment-render.ts";
import { MIGRATIONS } from "../src/lib/migrations.ts";

test("评论链接工具：URL 提取保序、去尾部标点，不与中文正文粘连", () => {
  assert.equal(trimCommentUrl("https://u.jd.com/abc，"), "https://u.jd.com/abc");
  assert.equal(trimCommentUrl("https://item.jd.com/1.html)."), "https://item.jd.com/1.html");
  assert.deepEqual(
    extractCommentUrls("领券https://u.jd.com/a1下单，再看 https://p.pinduoduo.com/b2。"),
    ["https://u.jd.com/a1", "https://p.pinduoduo.com/b2"]
  );
  assert.equal(countCommentLinkSlots("a[链接]b[链接]"), 2);
  assert.equal(countCommentLinkSlots("无链接"), 0);
});

test("站内评论预处理：纯链接文本为空（拒绝），带文字保留占位与 URL 顺序", () => {
  const only = prepareSiteComment("https://example.com/only-link-1");
  assert.equal(only.text, "");
  assert.equal(only.urls.length, 1);

  const mixed = prepareSiteComment("好价https://u.jd.com/abc，快冲 https://p.pinduoduo.com/xyz");
  assert.equal(mixed.text, "好价 ，快冲");
  assert.equal(mixed.content, "好价[链接]，快冲 [链接]");
  assert.deepEqual(mixed.urls, ["https://u.jd.com/abc", "https://p.pinduoduo.com/xyz"]);
  assert.equal(countCommentLinkSlots(mixed.content), mixed.urls.length);
});

test("站内评论预处理：超过 200 字被截断后只保留仍在正文里的占位槽", () => {
  const raw = `${"字".repeat(195)} https://u.jd.com/abc`;
  const prepared = prepareSiteComment(raw);
  assert.equal(prepared.content.length, 200);
  assert.equal(countCommentLinkSlots(prepared.content), prepared.urls.length);
  if (countCommentLinkSlots(prepared.content) === 0) assert.deepEqual(prepared.urls, []);
});

test("评论渲染：已转链占位还原为带 sponsored 的目标链接", () => {
  const html = renderCommentContent("领券[链接]下单", [
    {
      slot: 0,
      raw_url: "https://u.jd.com/abc",
      target_url: "https://union-click.jd.com/ours",
      provider: "jd",
      label: "去京东购买",
    },
  ]);
  assert.ok(html.includes('href="https://union-click.jd.com/ours"'));
  assert.ok(html.includes('rel="nofollow sponsored noopener noreferrer"'));
  assert.ok(html.includes(">去京东购买</a>"));
  assert.ok(html.startsWith("领券<a "));
  assert.ok(html.endsWith("</a>下单"));
});

test("评论渲染：未转链但白名单内回落原链，非白名单/缺槽位保持纯文本占位", () => {
  const unconverted = renderCommentContent("[链接]", [
    {
      slot: 0,
      raw_url: "https://item.jd.com/123.html",
      target_url: "",
      provider: "",
      label: "",
    },
  ]);
  assert.ok(unconverted.includes('href="https://item.jd.com/123.html"'));
  assert.ok(unconverted.includes('rel="nofollow noopener noreferrer"'));
  assert.ok(!unconverted.includes("sponsored"));

  const blocked = renderCommentContent("[链接][链接]", [
    {
      slot: 0,
      raw_url: "https://evil.example.com/x",
      target_url: "",
      provider: "",
      label: "",
    },
    {
      slot: 1,
      raw_url: "https://evil.example.com/y",
      target_url: "javascript:alert(1)",
      provider: "jd",
      label: "去京东购买",
    },
  ]);
  assert.equal(blocked, "[链接][链接]");
  assert.ok(!blocked.includes("<a "));
});

test("评论渲染：全量转义正文，占位按出现顺序匹配 slot（与链接数组顺序无关）", () => {
  const html = renderCommentContent('<script>alert("x")</script>[链接] [链接]', [
    {
      slot: 0,
      raw_url: "https://u.jd.com/a",
      target_url: "https://p.pinduoduo.com/p1",
      provider: "pdd",
      label: "去拼多多购买",
    },
  ]);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(html.includes("去拼多多购买"));
  // 第二个占位没有对应 slot → 保持纯文本
  assert.ok(html.endsWith(" [链接]"));
  assert.equal(html.split("<a ").length - 1, 1);
});

test("迁移 v45：创建 comment_links 表与唯一 index，且可重复执行", () => {
  const migration = MIGRATIONS.find((m) => m.version === 45);
  assert.ok(migration, "缺少 v45 迁移");
  assert.equal(migration.name, "comment_links");
  const db = new Database(":memory:");
  for (const sql of migration.sql) db.exec(sql);
  // 幂等重跑
  for (const sql of migration.sql) db.exec(sql);
  const cols = (db.prepare("PRAGMA table_info(comment_links)").all() as { name: string }[]).map(
    (c) => c.name
  );
  assert.deepEqual(cols, [
    "id",
    "comment_id",
    "post_id",
    "slot",
    "raw_url",
    "target_url",
    "provider",
    "label",
  ]);
  const idx = (db.prepare("PRAGMA index_list(comment_links)").all() as { name: string }[]).map(
    (i) => i.name
  );
  assert.ok(idx.includes("uq_comment_links_slot"));
  assert.ok(idx.includes("idx_comment_links_post"));
  db.prepare(
    `INSERT INTO comment_links (comment_id, post_id, slot, raw_url) VALUES (1, 2, 0, ?)`
  ).run("https://u.jd.com/a");
  assert.throws(() =>
    db
      .prepare(`INSERT INTO comment_links (comment_id, post_id, slot, raw_url) VALUES (1, 2, 0, ?)`)
      .run("https://u.jd.com/b")
  );
  db.close();
});

test("占位符常量与渲染输入一致", () => {
  assert.equal(COMMENT_LINK_PLACEHOLDER, "[链接]");
});

// —— b28-c4-comment-links 追加夹具：多候选落地页回写归位（纯追加，不改既有断言） ——
const { after: afterCommentLinksFixtures } = await import("node:test");
const fsFixture = await import("node:fs");
const osFixture = await import("node:os");
const pathFixture = await import("node:path");

const fixtureDir = fsFixture.mkdtempSync(
  pathFixture.join(osFixture.tmpdir(), "xbj-comment-links-")
);
process.env.DB_PATH = pathFixture.join(fixtureDir, "test.db");
delete process.env.SEED_DEMO;
register("./support/loader.mjs", import.meta.url);

const dbFixture = await import("../src/lib/db.ts");
const { embeddedTargetOf } = await import("../src/lib/inbound-links.ts");
const { convertPendingCommentLinks, storeCommentLinkCandidates } =
  await import("../src/lib/comment-link-store.ts");
type FixtureConvert = NonNullable<Parameters<typeof convertPendingCommentLinks>[0]["convert"]>;

afterCommentLinksFixtures(async () => {
  await dbFixture.closeStore();
  fsFixture.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 离线 resolver 夹具：按短链返回落地页，无网络 */
function fixtureResolve(resolutions: Record<string, string>) {
  return async (rawUrl: string) => {
    const finalUrl = resolutions[rawUrl] ?? "";
    return finalUrl ? { finalUrl } : null;
  };
}

/**
 * 模拟 convertAffiliateLinks：输入为多条短链的同批文本，经 opts.resolveShortLink 解析出
 * 落地页后，provider 以落地页作为 rawUrl 返回 converted 结果（复现线上丢回写的形态）。
 */
function fixtureConverter(targets: Record<string, string>): FixtureConvert {
  return (async (body, opts) => {
    const urls = String(body)
      .split("\n")
      .map((u) => u.trim())
      .filter(Boolean);
    const out: Awaited<ReturnType<FixtureConvert>> = [];
    for (const url of urls) {
      const resolved = await opts?.resolveShortLink?.(url, AbortSignal.timeout(1000));
      const landing = resolved?.finalUrl ?? embeddedTargetOf(url) ?? url;
      out.push({
        provider: "jd",
        rawUrl: landing,
        status: "converted",
        targetUrl: targets[landing] ?? "",
        label: "去京东购买",
      });
    }
    return out;
  }) as FixtureConvert;
}

async function readFixtureLinks(postId: number) {
  return dbFixture.all<{
    comment_id: number;
    slot: number;
    raw_url: string;
    target_url: string;
    provider: string;
    label: string;
  }>(
    `SELECT comment_id, slot, raw_url, target_url, provider, label FROM comment_links
      WHERE post_id = ? ORDER BY comment_id ASC, slot ASC`,
    [postId]
  );
}

test("评论链接多候选：不同短链同批转出落地页 rawUrl 时各自归位、不串写", async () => {
  const postId = 9001;
  const shortA = "https://t.cn/A1";
  const shortB = "https://3.cn/B2";
  const landingA = "https://item.jd.com/111.html";
  const landingB = "https://item.jd.com/222.html";
  const targetA = "https://union-click.jd.com/our-111";
  const targetB = "https://union-click.jd.com/our-222";

  await storeCommentLinkCandidates(101, postId, [shortA]);
  await storeCommentLinkCandidates(102, postId, [shortB, shortA]); // 重复候选共用同一结果

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({ [shortA]: landingA, [shortB]: landingB }),
    convert: fixtureConverter({ [landingA]: targetA, [landingB]: targetB }),
  });

  assert.equal(converted, 3);
  const rows = await readFixtureLinks(postId);
  const bySlot = new Map(rows.map((r) => [`${r.comment_id}:${r.slot}`, r]));
  const a1 = bySlot.get("101:0");
  const b1 = bySlot.get("102:0");
  const b2 = bySlot.get("102:1");
  assert.equal(a1?.raw_url, shortA);
  assert.equal(a1?.target_url, targetA, "A 行必须拿 A 短链的推广链");
  assert.equal(a1?.provider, "jd");
  assert.equal(a1?.label, "去京东购买");
  assert.equal(b1?.raw_url, shortB);
  assert.equal(b1?.target_url, targetB, "B 行必须拿 B 短链的推广链");
  assert.equal(b1?.provider, "jd");
  assert.equal(b2?.raw_url, shortA);
  assert.equal(b2?.target_url, targetA, "重复短链行共用 A 的结果");
  assert.equal(b2?.provider, "jd");
});

test("评论链接多候选：中转页 ?url= 无网络解包成落地页时同样正确归位", async () => {
  const postId = 9003;
  const wrapperA = "https://source.example.com/jump?url=https%3A%2F%2Fitem.jd.com%2F333.html";
  const wrapperB = "https://source.example.com/jump?url=https%3A%2F%2Fitem.jd.com%2F444.html";
  const landingA = "https://item.jd.com/333.html";
  const landingB = "https://item.jd.com/444.html";
  const targetA = "https://union-click.jd.com/our-333";
  const targetB = "https://union-click.jd.com/our-444";

  await storeCommentLinkCandidates(301, postId, [wrapperA]);
  await storeCommentLinkCandidates(302, postId, [wrapperB]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({}),
    convert: fixtureConverter({ [landingA]: targetA, [landingB]: targetB }),
  });

  assert.equal(converted, 2);
  const rows = await readFixtureLinks(postId);
  assert.equal(rows[0]?.target_url, targetA);
  assert.equal(rows[0]?.provider, "jd");
  assert.equal(rows[1]?.target_url, targetB);
  assert.equal(rows[1]?.provider, "jd");
});

test("评论链接多候选：多条短链映射到同一落地页（歧义）时不误写任何一行", async () => {
  const postId = 9002;
  const shortA = "https://t.cn/SAME1";
  const shortB = "https://dwz.cn/SAME2";
  const sharedLanding = "https://item.jd.com/777.html";
  const sharedTarget = "https://union-click.jd.com/our-777";

  await storeCommentLinkCandidates(201, postId, [shortA]);
  await storeCommentLinkCandidates(202, postId, [shortB]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({
      [shortA]: sharedLanding,
      [shortB]: sharedLanding,
    }),
    convert: fixtureConverter({ [sharedLanding]: sharedTarget }),
  });

  assert.equal(converted, 0);
  const rows = await readFixtureLinks(postId);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.provider, "", "歧义落地页不得写到任何候选行");
    assert.equal(row.target_url, "");
    assert.equal(row.label, "");
  }
});

test("评论链接多候选：结果 rawUrl 无映射时不猜组、不串写", async () => {
  const postId = 9004;
  const shortA = "https://t.cn/UNK1";
  const shortB = "https://3.cn/UNK2";
  const unknownLanding = "https://item.jd.com/999.html";
  const target = "https://union-click.jd.com/our-999";

  await storeCommentLinkCandidates(401, postId, [shortA]);
  await storeCommentLinkCandidates(402, postId, [shortB]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({}),
    convert: fixtureConverter({ [unknownLanding]: target }),
  });

  assert.equal(converted, 0);
  for (const row of await readFixtureLinks(postId)) {
    assert.equal(row.provider, "");
    assert.equal(row.target_url, "");
  }
});

// —— b2-comment-links 追加回归断言（纯追加，不改既有断言） ——
test("站内评论字面 [链接] 转义后不抢真实推广链接槽位", () => {
  const prepared = prepareSiteComment("看[链接]下单 https://u.jd.com/abc");
  assert.equal(prepared.text, "看[链接]下单");
  assert.equal(prepared.content, "看［链接］下单 [链接]");
  assert.deepEqual(prepared.urls, ["https://u.jd.com/abc"]);
  assert.equal(countCommentLinkSlots(prepared.content), prepared.urls.length);

  const html = renderCommentContent(prepared.content, [
    {
      slot: 0,
      raw_url: "https://u.jd.com/abc",
      target_url: "https://union-click.jd.com/ours",
      provider: "jd",
      label: "去京东购买",
    },
  ]);
  assert.ok(html.startsWith("看［链接］下单 <a "), "推广链接必须落在真实的 URL 占位上");
  assert.ok(html.includes('href="https://union-click.jd.com/ours"'));
  assert.ok(!html.includes("下单 [链接]"), "手打字面 [链接] 不得被渲染成占位槽");

  const multi = prepareSiteComment("[链接]A https://u.jd.com/a1 [链接]B https://u.jd.com/b2");
  assert.equal(multi.content, "［链接］A [链接] ［链接］B [链接]");
  assert.deepEqual(multi.urls, ["https://u.jd.com/a1", "https://u.jd.com/b2"]);
});

test("评论链接 ?url= 中转页：真实 convertAffiliateLinks（JD config/transport 桩）可转链并归位", async () => {
  const { convertAffiliateLinks } = await import("../src/lib/affiliate.ts");
  const postId = 9005;
  const wrapper = "https://source.example.com/jump?url=https%3A%2F%2Fitem.jd.com%2F100555.html";
  const target = "https://union.click.jd.com/our-555";
  const transportBodies: string[] = [];

  await storeCommentLinkCandidates(501, postId, [wrapper]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({}),
    convert: (body, opts) =>
      convertAffiliateLinks(body, {
        ...opts,
        jd: {
          config: {
            appKey: "jd-key",
            appSecret: "jd-secret-test",
            pid: "1234567",
            siteId: "7654321",
            positionId: "99887766",
            apiUrl: "https://api.jd.com/routerjson",
            sceneId: "2",
            timeoutMs: 1000,
            maxRetries: 0,
            qps: 100,
            cacheTtlMs: 1000,
          },
          transport: async (req) => {
            transportBodies.push(req.body);
            return {
              status: 200,
              text: JSON.stringify({
                jd_union_open_promotion_common_get_response: {
                  result: JSON.stringify({ code: "200", data: { clickURL: target } }),
                },
              }),
            };
          },
          cached: async (_key, _ttl, fn) => fn(),
          rateLimit: () => ({ ok: true, remaining: 100, retryAfter: 0 }),
          assertPublic: async () => {},
        },
        pdd: { config: null },
        tb: { config: null },
      }),
  });

  assert.ok(transportBodies.length > 0, "真实转链必须对解包出的官方落地页发起网关请求");
  assert.equal(converted, 1);
  const rows = await readFixtureLinks(postId);
  assert.equal(rows[0]?.raw_url, wrapper);
  assert.equal(rows[0]?.target_url, target);
  assert.equal(rows[0]?.provider, "jd");
  assert.equal(rows[0]?.label, "去京东购买");
});

// —— c3-comment-backfill-coder 追加回归：http 落地归一 + 回补脚本落地页映射（纯追加，不改既有断言） ——
const { spawnSync: spawnFixtureSync } = await import("node:child_process");
const { fileURLToPath: fixtureFileUrlToPath } = await import("node:url");

/** 模拟 provider 对官方落地页的协议/host 归一（http→https、host 小写、保留查询参数） */
function fixtureProviderLanding(landing: string): string {
  const url = new URL(landing);
  url.protocol = "https:";
  return url.toString();
}

test("评论链接多候选：resolver 落地 http:// 且 provider 归一 https:// 时仍按落地页映射归位", async () => {
  const postId = 9006;
  const shortA = "https://t.cn/HTTP1";
  const shortB = "https://3.cn/HTTP2";
  const landingA = "http://item.jd.com/111.html";
  const landingB = "http://item.jd.com/222.html";
  const providerA = "https://item.jd.com/111.html";
  const providerB = "https://item.jd.com/222.html";
  const targetA = "https://union-click.jd.com/our-http-111";
  const targetB = "https://union-click.jd.com/our-http-222";
  const targets: Record<string, string> = { [providerA]: targetA, [providerB]: targetB };

  await storeCommentLinkCandidates(601, postId, [shortA]);
  await storeCommentLinkCandidates(602, postId, [shortB, shortA]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({ [shortA]: landingA, [shortB]: landingB }),
    convert: (async (body, opts) => {
      const urls = String(body)
        .split("\n")
        .map((u) => u.trim())
        .filter(Boolean);
      const out: Awaited<ReturnType<FixtureConvert>> = [];
      for (const url of urls) {
        const resolved = await opts?.resolveShortLink?.(url, AbortSignal.timeout(1000));
        // 复现 provider 把 http 官方商品直链归一成 https 后作为 rawUrl 返回
        const rawUrl = fixtureProviderLanding(resolved?.finalUrl ?? url);
        out.push({
          provider: "jd",
          rawUrl,
          status: "converted",
          targetUrl: targets[rawUrl] ?? "",
          label: "去京东购买",
        });
      }
      return out;
    }) as FixtureConvert,
  });

  assert.equal(converted, 3);
  const bySlot = new Map(
    (await readFixtureLinks(postId)).map((r) => [`${r.comment_id}:${r.slot}`, r])
  );
  assert.equal(bySlot.get("601:0")?.raw_url, shortA);
  assert.equal(bySlot.get("601:0")?.target_url, targetA, "http 落地 A 必须回写 A 的推广链");
  assert.equal(bySlot.get("602:0")?.raw_url, shortB);
  assert.equal(bySlot.get("602:0")?.target_url, targetB, "http 落地 B 必须回写 B 的推广链");
  assert.equal(bySlot.get("602:1")?.raw_url, shortA);
  assert.equal(bySlot.get("602:1")?.target_url, targetA, "重复短链共用 A 的结果");
  for (const row of bySlot.values()) assert.equal(row.provider, "jd");
});

test("评论链接落地页归一保留查询参数：http 落地同路径不同 query 与大写 host 不误判歧义", async () => {
  const postId = 9007;
  const shortA = "https://t.cn/QUERY1";
  const shortB = "https://3.cn/QUERY2";
  const landingA = "http://item.jd.com/333.html?color=red";
  const landingB = "http://ITEM.JD.COM/333.html?color=blue";
  const providerA = "https://item.jd.com/333.html?color=red";
  const providerB = "https://item.jd.com/333.html?color=blue";
  const targetA = "https://union-click.jd.com/our-query-red";
  const targetB = "https://union-click.jd.com/our-query-blue";
  const targets: Record<string, string> = { [providerA]: targetA, [providerB]: targetB };

  await storeCommentLinkCandidates(701, postId, [shortA]);
  await storeCommentLinkCandidates(702, postId, [shortB]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({ [shortA]: landingA, [shortB]: landingB }),
    convert: (async (body, opts) => {
      const urls = String(body)
        .split("\n")
        .map((u) => u.trim())
        .filter(Boolean);
      const out: Awaited<ReturnType<FixtureConvert>> = [];
      for (const url of urls) {
        const resolved = await opts?.resolveShortLink?.(url, AbortSignal.timeout(1000));
        const rawUrl = fixtureProviderLanding(resolved?.finalUrl ?? url);
        out.push({
          provider: "jd",
          rawUrl,
          status: "converted",
          targetUrl: targets[rawUrl] ?? "",
          label: "去京东购买",
        });
      }
      return out;
    }) as FixtureConvert,
  });

  assert.equal(converted, 2);
  const rows = await readFixtureLinks(postId);
  assert.equal(rows[0]?.target_url, targetA, "query=red 必须归位到 shortA");
  assert.equal(rows[1]?.target_url, targetB, "query=blue 必须归位到 shortB");
});

test("comment-links-backfill 脚本：同帖多评论短链 + ?url= 中转页两条评论槽均写回 provider", () => {
  const root = pathFixture.resolve(
    pathFixture.dirname(fixtureFileUrlToPath(import.meta.url)),
    ".."
  );
  const dir = fsFixture.mkdtempSync(pathFixture.join(osFixture.tmpdir(), "xbj-backfill-"));
  const dbPath = pathFixture.join(dir, "test.db");
  const optsOut = pathFixture.join(dir, "opts.jsonl");
  const runnerPath = pathFixture.join(dir, "mock-runner.mjs");
  const postId = 9101;
  const shortA = "https://t.cn/BF1";
  const shortB = "https://3.cn/BF2";
  const wrapperC = "https://source.example.com/jump?url=https%3A%2F%2Fitem.jd.com%2F333.html";
  const resolutions = {
    [shortA]: "http://item.jd.com/111.html",
    [shortB]: "http://item.jd.com/222.html",
  };
  const targets = {
    "https://item.jd.com/111.html": "https://union-click.jd.com/backfill-111",
    "https://item.jd.com/222.html": "https://union-click.jd.com/backfill-222",
    "https://item.jd.com/333.html": "https://union-click.jd.com/backfill-333",
  };
  const comments = [
    { sourceId: "c-bf-1", links: [shortA] },
    { sourceId: "c-bf-2", links: [shortB, wrapperC] },
  ];

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      source_url TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published'
    );
    CREATE TABLE comments (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE comment_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL,
      post_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      UNIQUE(comment_id, slot)
    );
  `);
  db.prepare("INSERT INTO posts (id, source_url, published_at) VALUES (?, ?, ?)").run(
    postId,
    "https://cjx8.com/post/9101",
    "2026-12-28 10:00:00"
  );
  db.prepare(
    "INSERT INTO comments (id, post_id, source, source_id, content) VALUES (?, ?, ?, ?, ?)"
  ).run(1001, postId, "cjx8", "c-bf-1", "好价[链接]");
  db.prepare(
    "INSERT INTO comments (id, post_id, source, source_id, content) VALUES (?, ?, ?, ?, ?)"
  ).run(1002, postId, "cjx8", "c-bf-2", "再看[链接]以及[链接]");
  db.close();

  // 仅替换来源页抓取、短链跟随与联盟转链；脚本其余流程（候选 SQL、映射、写库）原样执行
  const runner = `import fs from "node:fs";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const rootUrl = pathToFileURL(${JSON.stringify(root + pathFixture.sep)}).href;
const resolutions = ${JSON.stringify(resolutions)};
const targets = ${JSON.stringify(targets)};
const comments = ${JSON.stringify(comments)};
const optsOut = ${JSON.stringify(optsOut)};
const embedded = (url) => {
  try {
    const value = new URL(url).searchParams.get("url");
    return value && /^https?:\\/\\//i.test(value) ? value : null;
  } catch {
    return null;
  }
};
const normalize = (url) => String(url).replace(/^http:\\/\\//i, "https://");

mock.module(new URL("src/lib/cjx8-comment-fetch.ts", rootUrl).href, {
  namedExports: { fetchCjx8Comments: async () => comments },
});
mock.module(new URL("src/lib/shortlink.ts", rootUrl).href, {
  namedExports: {
    isJdLandingPage: () => false,
    resolveShortLink: async (rawUrl) => {
      const finalUrl = resolutions[rawUrl] ?? "";
      return finalUrl ? { finalUrl } : null;
    },
  },
});
mock.module(new URL("src/lib/affiliate.ts", rootUrl).href, {
  namedExports: {
    convertAffiliateLinks: async (body, opts) => {
      fs.appendFileSync(optsOut, JSON.stringify(opts ?? {}) + "\\n", "utf8");
      const urls = String(body).split("\\n").map((u) => u.trim()).filter(Boolean);
      const out = [];
      for (const url of urls) {
        const resolved = await opts?.resolveShortLink?.(url, AbortSignal.timeout(1000));
        const landing = normalize(resolved?.finalUrl ?? embedded(url) ?? url);
        if (targets[landing]) {
          out.push({ provider: "jd", rawUrl: landing, status: "converted", targetUrl: targets[landing], label: "去京东购买" });
        }
      }
      for (const url of opts?.extraUrls ?? []) {
        const landing = normalize(url);
        if (targets[landing]) {
          out.push({ provider: "jd", rawUrl: landing, status: "converted", targetUrl: targets[landing], label: "去京东购买" });
        }
      }
      return out;
    },
  },
});
await import(new URL("scripts/comment-links-backfill.mjs", rootUrl).href);
`;
  fsFixture.writeFileSync(runnerPath, runner, "utf8");

  try {
    const run = spawnFixtureSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--experimental-test-module-mocks",
        runnerPath,
        "--source",
        "cjx8",
        "--ids",
        String(postId),
        "--apply",
        "--delay",
        "0",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: dbPath,
          CJX8_DETAIL_FETCH_DISABLED: "1",
        },
        encoding: "utf8",
      }
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.includes("可转链=3"), run.stdout);

    const convertOpts = fsFixture
      .readFileSync(optsOut, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(convertOpts.length, 1);
    assert.ok(
      convertOpts[0].extraUrls?.includes("https://item.jd.com/333.html"),
      "必须给 convertAffiliateLinks 传 ?url= 解包出的内层目标"
    );

    const verify = new Database(dbPath, { readonly: true });
    const rows = verify
      .prepare(
        `SELECT comment_id, slot, raw_url, target_url, provider, label
           FROM comment_links WHERE post_id = ? ORDER BY comment_id ASC, slot ASC`
      )
      .all(postId) as Array<{
      comment_id: number;
      slot: number;
      raw_url: string;
      target_url: string;
      provider: string;
      label: string;
    }>;
    verify.close();
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => [r.raw_url, r.target_url, r.provider]),
      [
        [shortA, targets["https://item.jd.com/111.html"], "jd"],
        [shortB, targets["https://item.jd.com/222.html"], "jd"],
        [wrapperC, targets["https://item.jd.com/333.html"], "jd"],
      ],
      "两条评论的三个槽位必须按各自落地页写回 provider，不得串写或回写 0 行"
    );
  } finally {
    fsFixture.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// —— aff-guard-c2 追加回归：3s 预算/weiboPost 隔离 + 两层包装归位 + 计数/并发 ——

const { COMMENT_AFFILIATE_BUDGET_MS, COMMENT_DISABLED_WEIBO_POST } =
  await import("../src/lib/comment-link-store.ts");

test("源码契约：存量回填与入库同口径锁定 3s 预算、禁用 weiboPost 空桩与无前置落地登记（锚可执行语句）", () => {
  const root = pathFixture.resolve(
    pathFixture.dirname(fixtureFileUrlToPath(import.meta.url)),
    ".."
  );
  const storeSrc = fsFixture.readFileSync(
    pathFixture.join(root, "src/lib/comment-link-store.ts"),
    "utf8"
  );
  const scriptSrc = fsFixture.readFileSync(
    pathFixture.join(root, "scripts/comment-links-backfill.mjs"),
    "utf8"
  );
  assert.equal(COMMENT_AFFILIATE_BUDGET_MS, 3_000);
  assert.deepEqual(Object.keys(COMMENT_DISABLED_WEIBO_POST).sort(), [
    "fetchNoRedirect",
    "fetchText",
    "resolve",
  ]);
  assert.match(storeSrc, /export const COMMENT_AFFILIATE_BUDGET_MS = 3_000;/);
  assert.match(storeSrc, /export const COMMENT_DISABLED_WEIBO_POST = \{/);
  assert.match(scriptSrc, /export const COMMENT_AFFILIATE_BUDGET_MS = 3_000;/);
  assert.match(scriptSrc, /export const COMMENT_DISABLED_WEIBO_POST = \{/);
  assert.match(scriptSrc, /budgetMs:\s*COMMENT_AFFILIATE_BUDGET_MS/);
  assert.match(scriptSrc, /weiboPost:\s*COMMENT_DISABLED_WEIBO_POST/);
  assert.doesNotMatch(storeSrc, /if \(finalUrl && byKey\.has\(inputKey\)\)/);
  assert.doesNotMatch(scriptSrc, /if \(finalUrl && keyToRaw\.has\(inputKey\)\)/);
});

test("comment-links-backfill：permalink 只走禁用空桩（fetch 调用数 0）且注入 budgetMs=3000", () => {
  const root = pathFixture.resolve(
    pathFixture.dirname(fixtureFileUrlToPath(import.meta.url)),
    ".."
  );
  const dir = fsFixture.mkdtempSync(pathFixture.join(osFixture.tmpdir(), "xbj-bf-iso-"));
  const dbPath = pathFixture.join(dir, "test.db");
  const optsOut = pathFixture.join(dir, "opts.jsonl");
  const runnerPath = pathFixture.join(dir, "mock-runner.mjs");
  const postId = 9201;
  const permalink = "https://weibo.com/3194506490/RulMKfe1f";

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      source_url TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published'
    );
    CREATE TABLE comments (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE comment_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL,
      post_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      UNIQUE(comment_id, slot)
    );
  `);
  db.prepare("INSERT INTO posts (id, source_url, published_at) VALUES (?, ?, ?)").run(
    postId,
    "https://cjx8.com/post/9201",
    "2026-12-28 10:00:00"
  );
  db.prepare(
    "INSERT INTO comments (id, post_id, source, source_id, content) VALUES (?, ?, ?, ?, ?)"
  ).run(3001, postId, "cjx8", "c-iso-1", `转发[链接]`);
  db.close();

  // 先拿真实 convertAffiliateLinks，再用 mock.module 包裹以捕获 opts；全局 fetch 计数并阻断
  const runner = `import fs from "node:fs";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const rootUrl = pathToFileURL(${JSON.stringify(root + pathFixture.sep)}).href;
const optsOut = ${JSON.stringify(optsOut)};
const permalink = ${JSON.stringify(permalink)};
const fetchCalls = [];
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  throw new Error("评论路径不得发起网络请求: " + String(url));
};

const realAffiliate = await import(new URL("src/lib/affiliate.ts", rootUrl).href);

mock.module(new URL("src/lib/cjx8-comment-fetch.ts", rootUrl).href, {
  namedExports: {
    fetchCjx8Comments: async () => [{ sourceId: "c-iso-1", links: [permalink] }],
  },
});
mock.module(new URL("src/lib/shortlink.ts", rootUrl).href, {
  namedExports: { isJdLandingPage: () => false, resolveShortLink: async () => null },
});
mock.module(new URL("src/lib/affiliate.ts", rootUrl).href, {
  namedExports: {
    convertAffiliateLinks: async (body, opts) => {
      fs.appendFileSync(
        optsOut,
        JSON.stringify({
          budgetMs: opts?.budgetMs,
          weiboPostKeys: Object.keys(opts?.weiboPost ?? {}).sort(),
          fetchCalls: [...fetchCalls],
        }) + "\\n",
        "utf8"
      );
      return realAffiliate.convertAffiliateLinks(body, {
        ...opts,
        jd: {
          config: {
            appKey: "k", appSecret: "s", pid: "1", siteId: "2", positionId: "3",
            apiUrl: "https://api.jd.com/routerjson", sceneId: "1",
            timeoutMs: 1000, maxRetries: 0, qps: 100, cacheTtlMs: 1000,
          },
          transport: async () => ({ status: 200, text: "{}" }),
          cached: async (_k, _ttl, fn) => fn(),
          rateLimit: () => ({ ok: true, remaining: 100, retryAfter: 0 }),
          assertPublic: async () => {},
        },
        pdd: { config: null },
        tb: { config: null },
      });
    },
  },
});
await import(new URL("scripts/comment-links-backfill.mjs", rootUrl).href);
fs.appendFileSync(
  optsOut,
  JSON.stringify({ finalFetchCalls: [...fetchCalls] }) + "\\n",
  "utf8"
);
`;
  fsFixture.writeFileSync(runnerPath, runner, "utf8");

  try {
    const run = spawnFixtureSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--experimental-test-module-mocks",
        runnerPath,
        "--source",
        "cjx8",
        "--ids",
        String(postId),
        "--apply",
        "--delay",
        "0",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: dbPath,
          CJX8_DETAIL_FETCH_DISABLED: "1",
        },
        encoding: "utf8",
      }
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const records = fsFixture
      .readFileSync(optsOut, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const convertOpts = records.find((r) => "budgetMs" in r);
    const finalRecord = records.find((r) => "finalFetchCalls" in r);
    assert.equal(convertOpts?.budgetMs, 3000, "必须注入 3s 转链预算");
    assert.deepEqual(convertOpts?.weiboPostKeys, ["fetchNoRedirect", "fetchText", "resolve"]);
    assert.deepEqual(convertOpts?.fetchCalls, [], "convertAffiliateLinks 入口前不得有网络调用");
    assert.deepEqual(
      finalRecord?.finalFetchCalls,
      [],
      "permalink 评论在真实 convertAffiliateLinks 下必须 fetch 调用数 0"
    );
  } finally {
    fsFixture.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("评论链接两层包装评论：?url= 内层 t.cn 短链再解析时按别名归位到原评论槽", async () => {
  const postId = 9008;
  const innerShort = "https://t.cn/LAYER2A";
  const wrapper = `https://source.example.com/jump?url=${encodeURIComponent(innerShort)}`;
  const landing = "https://item.jd.com/555.html";
  const target = "https://union-click.jd.com/our-layer2";

  await storeCommentLinkCandidates(801, postId, [wrapper]);

  const converted = await convertPendingCommentLinks({
    postId,
    budgetMs: 1000,
    resolveShortLink: fixtureResolve({ [innerShort]: landing }),
    convert: (async (body, opts) => {
      const urls = String(body)
        .split("\n")
        .map((u) => u.trim())
        .filter(Boolean);
      const out: Awaited<ReturnType<FixtureConvert>> = [];
      for (const url of urls) {
        // 复现真实 convertAffiliateLinks：extraUrls 解包出的内层短链被交给 trackedResolve
        const inner = embeddedTargetOf(url) ?? url;
        const resolved = await opts?.resolveShortLink?.(inner, AbortSignal.timeout(1000));
        const rawUrl = String(resolved?.finalUrl ?? inner);
        out.push({
          provider: "jd",
          rawUrl,
          status: "converted",
          targetUrl: rawUrl === landing ? target : "",
          label: "去京东购买",
        });
      }
      return out;
    }) as FixtureConvert,
  });

  assert.equal(converted, 1);
  const rows = await readFixtureLinks(postId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.raw_url, wrapper);
  assert.equal(rows[0]?.target_url, target, "内层 t.cn 再解析出的落地页必须归位到原 wrapper 槽");
  assert.equal(rows[0]?.provider, "jd");
});

test("comment-links-backfill：两条 ?url= 内层短链评论各自归位、不串写", () => {
  const root = pathFixture.resolve(
    pathFixture.dirname(fixtureFileUrlToPath(import.meta.url)),
    ".."
  );
  const dir = fsFixture.mkdtempSync(pathFixture.join(osFixture.tmpdir(), "xbj-bf-l2-"));
  const dbPath = pathFixture.join(dir, "test.db");
  const runnerPath = pathFixture.join(dir, "mock-runner.mjs");
  const postId = 9202;
  const innerA = "https://t.cn/LAYER2BF1";
  const innerB = "https://t.cn/LAYER2BF2";
  const wrapperA = `https://source.example.com/jump?url=${encodeURIComponent(innerA)}`;
  const wrapperB = `https://source.example.com/jump?url=${encodeURIComponent(innerB)}`;
  const resolutions: Record<string, string> = {
    [innerA]: "https://item.jd.com/611.html",
    [innerB]: "https://item.jd.com/622.html",
  };
  const targets: Record<string, string> = {
    "https://item.jd.com/611.html": "https://union-click.jd.com/backfill-611",
    "https://item.jd.com/622.html": "https://union-click.jd.com/backfill-622",
  };
  const comments = [
    { sourceId: "c-l2-1", links: [wrapperA] },
    { sourceId: "c-l2-2", links: [wrapperB] },
  ];

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      source_url TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published'
    );
    CREATE TABLE comments (
      id INTEGER PRIMARY KEY,
      post_id INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE comment_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL,
      post_id INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      UNIQUE(comment_id, slot)
    );
  `);
  db.prepare("INSERT INTO posts (id, source_url, published_at) VALUES (?, ?, ?)").run(
    postId,
    "https://cjx8.com/post/9202",
    "2026-12-28 10:00:00"
  );
  db.prepare(
    "INSERT INTO comments (id, post_id, source, source_id, content) VALUES (?, ?, ?, ?, ?)"
  ).run(4001, postId, "cjx8", "c-l2-1", "好价[链接]");
  db.prepare(
    "INSERT INTO comments (id, post_id, source, source_id, content) VALUES (?, ?, ?, ?, ?)"
  ).run(4002, postId, "cjx8", "c-l2-2", "再看[链接]");
  db.close();

  const runner = `import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const rootUrl = pathToFileURL(${JSON.stringify(root + pathFixture.sep)}).href;
const resolutions = ${JSON.stringify(resolutions)};
const targets = ${JSON.stringify(targets)};
const comments = ${JSON.stringify(comments)};
const embedded = (url) => {
  try {
    const value = new URL(url).searchParams.get("url");
    return value && /^https?:\\/\\//i.test(value) ? value : null;
  } catch {
    return null;
  }
};

mock.module(new URL("src/lib/cjx8-comment-fetch.ts", rootUrl).href, {
  namedExports: { fetchCjx8Comments: async () => comments },
});
mock.module(new URL("src/lib/shortlink.ts", rootUrl).href, {
  namedExports: {
    isJdLandingPage: () => false,
    resolveShortLink: async (rawUrl) => {
      const finalUrl = resolutions[rawUrl] ?? "";
      return finalUrl ? { finalUrl } : null;
    },
  },
});
mock.module(new URL("src/lib/affiliate.ts", rootUrl).href, {
  namedExports: {
    convertAffiliateLinks: async (body, opts) => {
      const urls = [
        ...String(body).split("\\n").map((u) => u.trim()).filter(Boolean),
        ...(opts?.extraUrls ?? []),
      ];
      const out = [];
      const seen = new Set();
      for (const url of urls) {
        const inner = embedded(url) ?? url;
        const resolved = await opts?.resolveShortLink?.(inner, AbortSignal.timeout(1000));
        const landing = String(resolved?.finalUrl ?? inner);
        if (seen.has(landing) || !targets[landing]) continue;
        seen.add(landing);
        out.push({ provider: "jd", rawUrl: landing, status: "converted", targetUrl: targets[landing], label: "去京东购买" });
      }
      return out;
    },
  },
});
await import(new URL("scripts/comment-links-backfill.mjs", rootUrl).href);
`;
  fsFixture.writeFileSync(runnerPath, runner, "utf8");

  try {
    const run = spawnFixtureSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--experimental-test-module-mocks",
        runnerPath,
        "--source",
        "cjx8",
        "--ids",
        String(postId),
        "--apply",
        "--delay",
        "0",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: dbPath,
          CJX8_DETAIL_FETCH_DISABLED: "1",
        },
        encoding: "utf8",
      }
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.includes("可转链=2"), run.stdout);

    const verify = new Database(dbPath, { readonly: true });
    const rows = verify
      .prepare(
        `SELECT raw_url, target_url, provider FROM comment_links
          WHERE post_id = ? ORDER BY comment_id ASC, slot ASC`
      )
      .all(postId) as Array<{ raw_url: string; target_url: string; provider: string }>;
    verify.close();
    assert.deepEqual(
      rows.map((r) => [r.raw_url, r.target_url, r.provider]),
      [
        [wrapperA, targets[resolutions[innerA]], "jd"],
        [wrapperB, targets[resolutions[innerB]], "jd"],
      ],
      "两条两层包装评论必须各自归位、不得串写"
    );
  } finally {
    fsFixture.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("storeCommentLinkCandidates：重复写入同 (comment_id, slot) 时 written 只计实际新增行", async () => {
  const postId = 9010;
  const first = await storeCommentLinkCandidates(1001, postId, ["https://u.jd.com/dup"]);
  const second = await storeCommentLinkCandidates(1001, postId, ["https://u.jd.com/dup"]);
  assert.equal(first, 1);
  assert.equal(second, 0, "INSERT OR IGNORE 未插入时不得计入 written");
  assert.equal((await readFixtureLinks(postId)).length, 1);
});

test("convertPendingCommentLinks：并发回写同行时 provider='' 条件保证仅一次 converted 且不覆盖", async () => {
  const postId = 9011;
  const short = "https://t.cn/RACE1";
  const landing = "https://item.jd.com/888.html";
  const targetA = "https://union-click.jd.com/race-a";
  const targetB = "https://union-click.jd.com/race-b";
  await storeCommentLinkCandidates(1101, postId, [short]);

  let releaseA: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const convertA = (async (body, opts) => {
    await gate;
    return fixtureConverter({ [landing]: targetA })(body, opts);
  }) as FixtureConvert;
  const convertB = (async (body, opts) => {
    releaseA();
    return fixtureConverter({ [landing]: targetB })(body, opts);
  }) as FixtureConvert;

  const [a, b] = await Promise.all([
    convertPendingCommentLinks({
      postId,
      budgetMs: 1000,
      resolveShortLink: fixtureResolve({ [short]: landing }),
      convert: convertA,
    }),
    convertPendingCommentLinks({
      postId,
      budgetMs: 1000,
      resolveShortLink: fixtureResolve({ [short]: landing }),
      convert: convertB,
    }),
  ]);
  assert.equal(
    a + b,
    1,
    "UPDATE 必须带 AND provider=''，并发回写只有 1 次实际变更被计入 converted"
  );
  const rows = await readFixtureLinks(postId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.provider, "jd");
  assert.ok([targetA, targetB].includes(rows[0]?.target_url ?? ""));
});
