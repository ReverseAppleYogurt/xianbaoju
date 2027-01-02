/**
 * /jump 的库内转链解析回归：临时库 + 假推广链，不依赖联盟凭据、不联网。
 *
 * db.ts 的 DB_PATH 是模块级常量，必须在 import 之前指向临时库；
 * src 内部的无扩展名 import 由 tests/support/loader.mjs 补齐。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { invalidateReadCache } from "../src/lib/cache.ts";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type JumpModule = typeof import("../src/lib/jump-link.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-jump-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let jump: JumpModule;
// DB_PATH 是 db.ts 的模块级常量：queries 必须在 before() 设置 DB_PATH 后动态 import。
let queries: QueriesModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of [
    "DB_PATH",
    "SEED_DEMO",
    "STAT_VISITOR_SALT",
    "TZ_OFFSET",
    "ADMIN_ALLOWED_IPS",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  process.env.STAT_VISITOR_SALT = "test-jump-salt";
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  // 正向 trackClick 用例不能被外部注入的 admin 白名单意外命中
  delete process.env.ADMIN_ALLOWED_IPS;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  jump = await import("../src/lib/jump-link.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  invalidateReadCache();
  await db.getStore();
}

async function addLink(input: {
  postId: number;
  rawUrl: string;
  targetUrl: string;
  provider?: string;
}): Promise<number> {
  return db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, '去京东购买', ?)`,
    [input.postId, input.rawUrl, input.targetUrl, input.provider ?? ""]
  );
}

/** 带 posts/channels 的点击统计 fixture，避免 trackClick 更新到不存在的帖子 */
async function freshMonetizedFixture(input?: {
  rawUrl?: string;
  targetUrl?: string;
  provider?: string;
}): Promise<{ linkId: number; postId: number; channelSlug: string }> {
  await freshDb();
  const channelSlug = "jump-test-deals";
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES (?, '测试优惠', '[优惠]', '#f00')`,
    [channelSlug]
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'jump trackClick test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, '去京东购买', ?)`,
    [
      postId,
      input?.rawUrl ?? "https://u.jd.com/abc12345",
      input?.targetUrl ?? "https://item.jd.com/100000.html?utm_source=my-site",
      input?.provider ?? "jd",
    ]
  );
  return { linkId, postId, channelSlug };
}

test("/jump：命中同帖 provider 行跳推广链，带营销参数的 raw_url 归一化后也能命中", async () => {
  await freshDb();
  await addLink({
    postId: 1,
    rawUrl: "https://u.jd.com/abc12345",
    targetUrl: "https://item.jd.com/100000.html?utm_source=my-site",
    provider: "jd",
  });
  // 上游原链行（provider 为空）不能把推广链顶掉
  await addLink({
    postId: 1,
    rawUrl: "https://u.jd.com/abc12345",
    targetUrl: "https://u.jd.com/abc12345",
  });
  // 别的帖子同 URL 不能串用
  await addLink({
    postId: 2,
    rawUrl: "https://u.jd.com/abc12345",
    targetUrl: "https://item.jd.com/999999.html",
    provider: "jd",
  });

  const target = await jump.resolveJumpTarget(
    "https://u.jd.com/abc12345?utm_source=upstream&spm=abc#tail",
    1,
    []
  );
  assert.ok(target);
  assert.equal(target.hostname, "item.jd.com");
  assert.equal(target.href, "https://item.jd.com/100000.html?utm_source=my-site");
});

test("/jump：未命中 provider 行时跳原链", async () => {
  await freshDb();
  await addLink({
    postId: 3,
    rawUrl: "https://u.jd.com/xyz12345",
    targetUrl: "https://item.jd.com/888888.html",
    provider: "",
  });
  const target = await jump.resolveJumpTarget("https://item.jd.com/777777.html", 3, []);
  assert.ok(target);
  assert.equal(target.href, "https://item.jd.com/777777.html");
});

test("/jump：替换后的推广链也要过白名单，非法目标不产生开放重定向", async () => {
  await freshDb();
  await addLink({
    postId: 4,
    rawUrl: "https://item.jd.com/444444.html",
    targetUrl: "https://evil.example.com/steal",
    provider: "jd",
  });
  const fallback = await jump.resolveJumpTarget("https://item.jd.com/444444.html", 4, []);
  assert.ok(fallback);
  assert.equal(fallback.hostname, "item.jd.com", "脏推广链必须回落原链");

  const blocked = await jump.resolveJumpTarget("https://evil.example.com/x", 4, []);
  assert.equal(blocked, null, "非白名单原链不能借 /jump 中转");
});

test("/jump：查库失败降级跳原链（不 500）", async () => {
  await freshDb();
  await db.run("DROP TABLE post_links");
  const target = await jump.resolveJumpTarget("https://m.tb.cn/h.jQc8iSU", 5, []);
  assert.ok(target);
  assert.equal(target.href, "https://m.tb.cn/h.jQc8iSU");
});

test("/jump：合法 postId + 上游归因链且库内无推广链 → 保持原链放行且仍过白名单（2026-12-14 口径）", async () => {
  await freshDb();
  const upstream = "https://u.jd.com/abc12345";
  // provider 为空的上游行不算「已转链的推广目标」
  await addLink({ postId: 9, rawUrl: upstream, targetUrl: upstream });
  assert.equal(await jump.findMonetizedJumpTarget(9, upstream), null);

  // 路由已不再按上游归因链拦回详情页；resolveJumpTarget 仍过白名单闸门，
  // 无我方 promo 行时保持原链放行（佣金归上游，用户 2026-12-14 明确不介意）。
  for (const u of [
    upstream,
    "https://m.tb.cn/h.jQc8iSU",
    "https://p.pinduoduo.com/abc",
    "https://item.jd.com/1.html?utm_campaign=upstream",
  ]) {
    const target = await jump.resolveJumpTarget(u, 9, []);
    assert.ok(target, `${u} 应在白名单内放行`);
    assert.equal(target.href, u);
  }
  // 放行不等于放开白名单：非白名单原链仍不能借 /jump 中转
  assert.equal(await jump.resolveJumpTarget("https://evil.example.com/x", 9, []), null);
});

test("/jump：同帖已有推广链时不拦截，仍解析到推广链", async () => {
  await freshDb();
  const upstream = "https://u.jd.com/abc12345";
  const promo = "https://item.jd.com/100000.html?utm_source=my-site";
  await addLink({ postId: 10, rawUrl: upstream, targetUrl: promo, provider: "jd" });

  const monetized = await jump.findMonetizedJumpTarget(10, upstream);
  assert.equal(monetized, promo);
  assert.equal(jump.shouldBlockUpstreamJump(upstream, 10, monetized), false);

  const target = await jump.resolveJumpTarget(upstream, 10, []);
  assert.ok(target);
  assert.equal(target.href, promo);
});

test("/jump：非法 / 无 postId、非上游链保持原行为（不拦截，跳原链）", async () => {
  await freshDb();
  const upstream = "https://u.jd.com/abc12345";

  assert.equal(jump.shouldBlockUpstreamJump(upstream, null, null), false);
  assert.equal(jump.shouldBlockUpstreamJump(upstream, 0, null), false);
  assert.equal(jump.shouldBlockUpstreamJump("https://item.jd.com/777777.html", 11, null), false);

  const noPost = await jump.resolveJumpTarget(upstream, null, []);
  assert.ok(noPost);
  assert.equal(noPost.href, upstream);
  const badPost = await jump.resolveJumpTarget(upstream, 0, []);
  assert.ok(badPost);
  assert.equal(badPost.href, upstream);
});

test("/jump 路由仍用 POST_ID_RE + resolveJumpTarget + 白名单跳转头（源码锁定）", () => {
  const src = fs.readFileSync(new URL("../src/app/jump/route.ts", import.meta.url), "utf8");
  assert.match(src, /POST_ID_RE/);
  assert.match(src, /resolveJumpTarget\(u, postId, extraHosts\)/);
  // 2026-12-14：无 promo 行时保持原链放行（仍过白名单），路由不得再拦回详情页
  assert.ok(
    !src.includes("shouldBlockUpstreamJump("),
    "路由不得再调用 shouldBlockUpstreamJump 拦回详情页"
  );
  assert.ok(!src.includes("isUpstreamAffiliateLink"), "路由不得再按上游归因链拦截");
  assert.ok(
    !src.includes("redirectTo(`/p/${postId}`)"),
    "路由不得存在 302 回 /p/<postId> 的拦截分支"
  );
  assert.match(src, /NextResponse\.redirect\(target\.href, 302\)/);
  assert.match(src, /X-Robots-Tag/);
  assert.match(src, /X-Jump-Post/);
  assert.doesNotMatch(src, /convertAffiliateLinks|fetch\(/, "跳转期不能调用联盟 API 或联网");

  const page = fs.readFileSync(
    new URL("../src/app/(site)/p/[id]/page.tsx", import.meta.url),
    "utf8"
  );
  assert.ok(page.includes("text={`${SITE_URL}/go/${link.id}`}"), "复制链接必须走站内 /go");
  assert.ok(page.includes("href={originalHref}"), "原文入口仍指向聚合站原链");
});

test("/jump：findMonetizedJumpLink 命中返回 id/channel_slug，provider 空行不顶替", async () => {
  await freshDb();
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES ('jump-test-deals', '测试优惠', '[优惠]', '#f00')`
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'jump findMonetizedJumpLink test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const upstream = "https://u.jd.com/abc12345";
  const promo = "https://item.jd.com/100000.html?utm_source=my-site";
  // provider 空行先插，且 ORDER BY id ASC 会先看到它；归一化匹配必须跳过它
  await addLink({ postId, rawUrl: upstream, targetUrl: upstream });
  const promoId = await addLink({ postId, rawUrl: upstream, targetUrl: promo, provider: "jd" });

  const hit = await jump.findMonetizedJumpLink(postId, `${upstream}?utm_source=upstream#tail`);
  assert.deepEqual(hit, { id: promoId, target_url: promo, channel_slug: "jump-test-deals" });
  assert.equal(await jump.findMonetizedJumpTarget(postId, upstream), promo);
});

test("/jump：findWinningJumpLink 仅胜出推广链命中，脏目标/无 postId 返回 null", async () => {
  const { linkId, postId, channelSlug } = await freshMonetizedFixture();
  const rawUrl = "https://u.jd.com/abc12345";
  const finalTarget = await jump.resolveJumpTarget(rawUrl, postId, []);
  assert.ok(finalTarget);
  assert.deepEqual(await jump.findWinningJumpLink(rawUrl, postId, finalTarget, []), {
    id: linkId,
    channel_slug: channelSlug,
  });
  assert.equal(await jump.findWinningJumpLink(rawUrl, null, finalTarget, []), null);
  assert.equal(
    await jump.findWinningJumpLink(rawUrl, postId, new URL("https://item.jd.com/999999.html"), []),
    null,
    "最终目标不等于推广目标时不记点击"
  );

  const dirtyRaw = "https://u.jd.com/dirty123";
  await addLink({
    postId,
    rawUrl: dirtyRaw,
    targetUrl: "https://evil.example.com/steal",
    provider: "jd",
  });
  const fallback = await jump.resolveJumpTarget(dirtyRaw, postId, []);
  assert.ok(fallback);
  assert.equal(fallback.href, dirtyRaw, "脏推广链必须回落原链");
  assert.equal(await jump.findWinningJumpLink(dirtyRaw, postId, fallback, []), null);
});

test("/jump：胜出推广链 trackClick 写 clean 计数与 /jump 事件，且不泄露 referer token", async () => {
  const { linkId, postId, channelSlug } = await freshMonetizedFixture();
  const rawUrl = "https://u.jd.com/abc12345";
  const target = await jump.resolveJumpTarget(rawUrl, postId, []);
  assert.ok(target);
  const promo = await jump.findWinningJumpLink(rawUrl, postId, target, []);
  assert.deepEqual(promo, { id: linkId, channel_slug: channelSlug });
  assert.ok(promo);

  await queries.trackClick(promo.id, postId, {
    path: "/jump",
    referer: "https://www.baidu.com/s?wd=x&token=SECRET",
    url: new URL("https://xianbaoju.com/jump?u=https%3A%2F%2Fu.jd.com%2Fabc12345&p=1"),
    ip: "203.0.113.9",
    ua: "test-agent",
    channelSlug: promo.channel_slug,
  });

  const counters = await db.one<{
    clicks: number;
    clicksClean: number;
    pv: number;
    pvClean: number;
  }>(
    `SELECT l.clicks, l.clicks_clean AS clicksClean, p.pv, p.pv_clean AS pvClean
       FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [promo.id, postId]
  );
  assert.equal(counters?.clicks, 1);
  assert.equal(counters?.clicksClean, 1);
  assert.equal(counters?.pv, 1);
  assert.equal(counters?.pvClean, 1);

  const clickRow = await db.one<{ postId: number; linkId: number; clean: number }>(
    `SELECT post_id AS postId, link_id AS linkId, is_clean AS clean FROM link_clicks LIMIT 1`
  );
  assert.equal(clickRow?.postId, postId);
  assert.equal(clickRow?.linkId, promo.id);
  assert.equal(clickRow?.clean, 1);

  const detail = await db.one<{ c: number; clean: number }>(
    "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
  );
  assert.equal(Number(detail?.c), 1);
  assert.equal(Number(detail?.clean), 1, "link_clicks.is_clean=1 不得缺失");

  const event = await db.one<{
    kind: string;
    target_id: number;
    path: string;
    channel_slug: string;
  }>("SELECT kind, target_id, path, channel_slug FROM stat_events LIMIT 1");
  assert.equal(event?.kind, "click");
  assert.equal(Number(event?.target_id), postId);
  assert.equal(event?.path, "/jump");
  assert.equal(event?.channel_slug, channelSlug);
  assert.ok(!JSON.stringify(event).includes("SECRET"), "referer token 不得进 stat_events");
});

test("/jump：排除 IP 时 trackClick 早退，不写计数与事件", async () => {
  const { linkId, postId } = await freshMonetizedFixture();
  await queries.trackClick(linkId, postId, {
    path: "/jump",
    referer: "https://www.baidu.com/s?wd=x&token=SECRET",
    url: new URL("https://xianbaoju.com/jump?u=https%3A%2F%2Fu.jd.com%2Fabc12345"),
    ip: "127.0.0.1",
    ua: "test-agent",
    channelSlug: "jump-test-deals",
  });

  const counters = await db.one<{
    clicks: number;
    clicksClean: number;
    pv: number;
    pvClean: number;
  }>(
    `SELECT l.clicks, l.clicks_clean AS clicksClean, p.pv, p.pv_clean AS pvClean
       FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [linkId, postId]
  );
  assert.equal(counters?.clicks, 0);
  assert.equal(counters?.clicksClean, 0);
  assert.equal(counters?.pv, 0);
  assert.equal(counters?.pvClean, 0);
  const detail = await db.one<{ c: number; clean: number }>(
    "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
  );
  assert.equal(Number(detail?.c), 0);
  assert.equal(Number(detail?.clean), 0);
  const event = await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM stat_events");
  assert.equal(Number(event?.c), 0);
});

test("/jump：上游链的脏 provider 目标不算合法推广目标，回落原链（G1）", async () => {
  await freshDb();
  const upstream = "https://u.jd.com/abc12345";
  const dirtyTarget = "https://evil.example.com/steal";
  await addLink({ postId: 13, rawUrl: upstream, targetUrl: dirtyTarget, provider: "jd" });

  const monetized = await jump.findMonetizedJumpTarget(13, upstream, []);
  assert.equal(monetized, null, "脏 provider 目标不能算库内合法推广目标");
  // 脏目标不过白名单 → resolveJumpTarget 必须回落原链放行，不能 302 到 evil
  // （2026-12-14 口径下不再拦回详情页）。
  const upstreamFallback = await jump.resolveJumpTarget(upstream, 13, []);
  assert.ok(upstreamFallback);
  assert.equal(upstreamFallback.href, upstream);

  // extraHosts 明确放宽时才认这个域名，证明白名单口径确实贯穿到查库这一步
  assert.equal(await jump.findMonetizedJumpTarget(13, upstream, ["evil.example.com"]), dirtyTarget);

  // 非上游原链仍按既有语义回落原链，不返回开放重定向
  const original = "https://item.jd.com/444444.html";
  await addLink({ postId: 13, rawUrl: original, targetUrl: dirtyTarget, provider: "jd" });
  const fallback = await jump.resolveJumpTarget(original, 13, []);
  assert.ok(fallback);
  assert.equal(fallback.href, original);
});

test("/jump：同帖多条归一化匹配行，首行脏目标不饿死后续合法推广行（G2）", async () => {
  await freshDb();
  const channelSlug = "jump-test-deals";
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES (?, '测试优惠', '[优惠]', '#f00')`,
    [channelSlug]
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'jump dirty-first test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const rawUrl = "https://u.jd.com/abc12345";
  const promo = "https://item.jd.com/100000.html?utm_source=my-site";
  const dirtyId = await addLink({
    postId,
    rawUrl,
    targetUrl: "https://evil.example.com/steal",
    provider: "jd",
  });
  const goodId = await addLink({
    postId,
    rawUrl: `${rawUrl}?utm_source=upstream`,
    targetUrl: promo,
    provider: "jd",
  });
  assert.ok(goodId > dirtyId, "脏行必须先插，才能验证不会饿死后续合法行");

  const normalizedRaw = `${rawUrl}?utm_source=upstream&spm=abc#tail`;
  const hit = await jump.findMonetizedJumpLink(postId, normalizedRaw, []);
  assert.deepEqual(hit, { id: goodId, target_url: promo, channel_slug: channelSlug });
  assert.equal(await jump.findMonetizedJumpTarget(postId, normalizedRaw, []), promo);

  const target = await jump.resolveJumpTarget(normalizedRaw, postId, []);
  assert.ok(target);
  assert.equal(target.href, promo);
  assert.deepEqual(await jump.findWinningJumpLink(normalizedRaw, postId, target, []), {
    id: goodId,
    channel_slug: channelSlug,
  });
});

test("/jump 路由：extraHosts 先加载，再供白名单放行解析复用（源码锁定）", () => {
  const src = fs.readFileSync(new URL("../src/app/jump/route.ts", import.meta.url), "utf8");
  const hostsAt = src.indexOf("extraHosts = safeRedirectHosts(await getSourceHosts())");
  const resolveAt = src.indexOf("resolveJumpTarget(u, postId, extraHosts)");
  assert.ok(hostsAt >= 0, "extraHosts 必须先加载");
  assert.ok(resolveAt >= 0, "放行解析必须复用 extraHosts 白名单口径");
  assert.ok(hostsAt < resolveAt, "extraHosts 必须在 resolveJumpTarget 之前加载");
  assert.ok(!src.includes("findMonetizedJumpTarget"), "路由不再单独查推广目标做拦截判定");
});
