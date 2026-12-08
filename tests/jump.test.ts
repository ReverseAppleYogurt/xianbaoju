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

const TMP_DIR = path.join(os.tmpdir(), `zhxb-jump-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let jump: JumpModule;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  jump = await import("../src/lib/jump-link.ts");
});

after(async () => {
  if (db) await db.closeStore();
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
}): Promise<void> {
  await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, '去京东购买', ?)`,
    [input.postId, input.rawUrl, input.targetUrl, input.provider ?? ""]
  );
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

test("/jump：合法 postId + 上游归因链且库内无推广链 → 拦截回 /p/<id>", async () => {
  await freshDb();
  const upstream = "https://u.jd.com/abc12345";
  // provider 为空的上游行不算「已转链的推广目标」
  await addLink({ postId: 9, rawUrl: upstream, targetUrl: upstream });
  assert.equal(await jump.findMonetizedJumpTarget(9, upstream), null);

  assert.equal(jump.shouldBlockUpstreamJump(upstream, 9, null), true);
  assert.equal(jump.shouldBlockUpstreamJump("https://m.tb.cn/h.jQc8iSU", 9, null), true);
  assert.equal(jump.shouldBlockUpstreamJump("https://p.pinduoduo.com/abc", 9, null), true);
  assert.equal(
    jump.shouldBlockUpstreamJump("https://item.jd.com/1.html?utm_campaign=upstream", 9, null),
    true
  );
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
  assert.ok(src.includes("isUpstreamAffiliateLink(u)"), "路由必须识别上游归因链");
  assert.ok(src.includes("findMonetizedJumpTarget(postId, u)"), "拦截前必须查同帖推广目标");
  assert.ok(
    src.includes("shouldBlockUpstreamJump(u, postId, monetizedTarget)"),
    "拦截判定必须复用 jump-link 纯函数"
  );
  assert.ok(src.includes("new URL(`/p/${postId}`, req.url)"), "无推广目标时回详情页");
  assert.match(src, /resolveJumpTarget\(u, postId, extraHosts\)/);
  assert.match(src, /NextResponse\.redirect\(target\.href, 302\)/);
  assert.match(src, /X-Robots-Tag/);
  assert.doesNotMatch(src, /convertAffiliateLinks|fetch\(/, "跳转期不能调用联盟 API 或联网");

  const page = fs.readFileSync(
    new URL("../src/app/(site)/p/[id]/page.tsx", import.meta.url),
    "utf8"
  );
  assert.ok(page.includes("text={`${SITE_URL}/go/${link.id}`}"), "复制链接必须走站内 /go");
  assert.ok(page.includes("href={originalHref}"), "原文入口仍指向聚合站原链");
});
