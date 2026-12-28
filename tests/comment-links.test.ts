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
