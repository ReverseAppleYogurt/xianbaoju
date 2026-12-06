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

test("/jump 路由仍用 POST_ID_RE + resolveJumpTarget + 白名单跳转头（源码锁定）", () => {
  const src = fs.readFileSync(new URL("../src/app/jump/route.ts", import.meta.url), "utf8");
  assert.match(src, /POST_ID_RE/);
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
