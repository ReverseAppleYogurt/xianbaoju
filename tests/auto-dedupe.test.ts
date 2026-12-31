/**
 * 自动存量去重（auto-dedupe.ts）回归测试：env 闸门、节流标记、dryRun 零写入、
 * 豁免项、并发锁、worker 路由挂载与新文件约束守卫。
 *
 * 与 dedupe-cjx8.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 每个用例前删库重开；全程离线，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { buildCjx8DedupeIndex } from "../src/lib/dedupe-cjx8.ts";

type DbModule = typeof import("../src/lib/db.ts");
type AutoDedupeModule = typeof import("../src/lib/auto-dedupe.ts");
type LockModule = typeof import("../src/lib/lock.ts");

register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-auto-dedupe-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");
const NOW_MS = Date.UTC(2026, 11, 31, 4, 0, 0);

let db: DbModule;
let auto: AutoDedupeModule;
let lock: LockModule;
let channelId = 0;
let seq = 0;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.AI_API_KEY;
  delete process.env.AUTO_DEDUPE_ENABLED;
  delete process.env.AUTO_DEDUPE_INTERVAL_MIN;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  auto = await import("../src/lib/auto-dedupe.ts");
  lock = await import("../src/lib/lock.ts");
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
  const g = globalThis as unknown as { __zhxbLocks?: Map<string, number> };
  g.__zhxbLocks?.clear();
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

type SeedPost = {
  title: string;
  price?: number | null;
  source_url?: string;
  source_name?: string;
  status?: string;
  is_pinned?: number;
  is_ad?: number;
};

async function seedPost(over: SeedPost): Promise<{ id: number; fingerprint: string }> {
  seq++;
  const fingerprint = `auto-dedupe-test-fp-${seq}`;
  const id = await db.insert(
    `INSERT INTO posts (channel_id, title, price, source_name, source_url, status,
                        is_pinned, is_ad, published_at, created_at, fingerprint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-12-30 10:00:00', '2026-12-30 10:00:00', ?)`,
    [
      channelId,
      over.title,
      over.price ?? null,
      over.source_name ?? "线报酷 · 最新线报",
      over.source_url ?? "https://example.com/ixbk/1",
      over.status ?? "published",
      over.is_pinned ?? 0,
      over.is_ad ?? 0,
      fingerprint,
    ]
  );
  return { id, fingerprint };
}

const ENV_KEYS = ["AUTO_DEDUPE_ENABLED", "AUTO_DEDUPE_INTERVAL_MIN"] as const;

async function withEnv<T>(
  env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => T | Promise<T>
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  for (const key of ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      const value = env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    } else {
      delete process.env[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const TITLE_A = "京东抽纸24包 券后29.9元";
const TITLE_B = "三只松鼠六味蛋黄酥600g12枚 14.9元";

test("autoDedupeEnabled：去空白后严格等于 '1' 才开，默认关", async () => {
  const cases: [string | undefined, boolean][] = [
    [undefined, false],
    ["", false],
    ["0", false],
    ["true", false],
    ["yes", false],
    ["1 x", false],
    ["1", true],
    [" 1 ", true],
  ];
  for (const [raw, want] of cases) {
    await withEnv({ AUTO_DEDUPE_ENABLED: raw }, () => {
      assert.equal(auto.autoDedupeEnabled(), want, `输入 ${JSON.stringify(raw)} 应得 ${want}`);
    });
  }
});

test("autoDedupeIntervalMinutes：默认 360，非法/空回退 360，向下取整且最小 5", async () => {
  const cases: [string | undefined, number][] = [
    [undefined, 360],
    ["", 360],
    ["   ", 360],
    ["abc", 360],
    ["12.9x", 360],
    ["720", 720],
    ["10", 10],
    ["12.9", 12],
    ["3", 5],
    ["0", 5],
    ["-5", 5],
  ];
  for (const [raw, want] of cases) {
    await withEnv({ AUTO_DEDUPE_INTERVAL_MIN: raw }, () => {
      assert.equal(
        auto.autoDedupeIntervalMinutes(),
        want,
        `输入 ${JSON.stringify(raw)} 应得 ${want}`
      );
    });
  }
});

test("未启用（默认）：runAutoDedupeIfDue 返回 null 且零副作用（不删帖、不写标记）", async () => {
  await freshDb();
  await seedPost({ title: TITLE_A, price: 29.9, source_url: "https://cjx8.com/post/2307966" });
  await seedPost({ title: TITLE_A, price: 29.9 });
  await withEnv(
    { AUTO_DEDUPE_ENABLED: undefined, AUTO_DEDUPE_INTERVAL_MIN: undefined },
    async () => {
      const result = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS });
      assert.equal(result, null);
    }
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      auto.AUTO_DEDUPE_LAST_RUN_KEY,
    ]),
    0
  );
});

test("到期运行：删除与官方来源重复的非官方历史帖，写指纹黑名单与节流标记，间隔内返回 null", async () => {
  await freshDb();
  await seedPost({
    title: TITLE_A,
    price: 29.9,
    source_url: "https://cjx8.com/post/2307966",
    source_name: "测试cjx8源",
  });
  const old = await seedPost({ title: TITLE_A, price: 29.9 });

  await withEnv({ AUTO_DEDUPE_ENABLED: "1" }, async () => {
    const first = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS });
    assert.ok(first);
    assert.equal(first.dryRun, false);
    assert.equal(first.scanned, 2);
    assert.equal(first.cjx8Indexed, 1);
    assert.equal(first.candidates, 1);
    assert.equal(first.deleted, 1);
    assert.equal(first.failed, 0);
    assert.equal(first.throttled, undefined);

    const remaining = await db.all<{ source_url: string }>("SELECT source_url FROM posts");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.source_url, "https://cjx8.com/post/2307966");
    assert.equal(
      await countRows(
        "SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ? AND reason = 'cjx8-dedupe'",
        [old.fingerprint]
      ),
      1
    );
    assert.equal(
      await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
        auto.AUTO_DEDUPE_LAST_RUN_KEY,
      ]),
      1
    );

    // 间隔内再次调用：直接 null（不扫描、不删、不改标记）
    const second = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS + 60_000 });
    assert.equal(second, null);
    const marker = await db.one<{ v: string }>("SELECT v FROM channels_meta WHERE k = ?", [
      auto.AUTO_DEDUPE_LAST_RUN_KEY,
    ]);
    assert.ok(marker?.v);

    // 标记早于一个间隔：再次运行
    await db.run("UPDATE channels_meta SET v = ? WHERE k = ?", [
      "2026-12-30 00:00:00",
      auto.AUTO_DEDUPE_LAST_RUN_KEY,
    ]);
    const third = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS });
    assert.ok(third);
    assert.equal(third.deleted, 0);
    assert.equal(third.candidates, 0);

    // 也可按 nowMs 推进跨过间隔：超过 360 分钟后再次运行
    const fourth = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS + 361 * 60_000 });
    assert.ok(fourth);
    assert.equal(fourth.scanned, 1);
  });
});

test("dryRun：零写入（不删帖、不写节流标记），候选数照常统计", async () => {
  await freshDb();
  await seedPost({ title: TITLE_A, price: 29.9, source_url: "https://cjx8.com/post/2307966" });
  await seedPost({ title: TITLE_A, price: 29.9 });

  await withEnv({ AUTO_DEDUPE_ENABLED: "1" }, async () => {
    const result = await auto.runAutoDedupeIfDue({ dryRun: true, nowMs: NOW_MS });
    assert.ok(result);
    assert.equal(result.dryRun, true);
    assert.equal(result.scanned, 2);
    assert.equal(result.candidates, 1);
    assert.equal(result.deleted, 0);
    assert.equal(result.failed, 0);
    const direct = await auto.runAutoDedupe({ dryRun: true });
    assert.equal(direct.dryRun, true);
    assert.equal(direct.candidates, 1);
    assert.equal(direct.deleted, 0);
  });
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints"), 0);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      auto.AUTO_DEDUPE_LAST_RUN_KEY,
    ]),
    0
  );
});

test("豁免与阈值：置顶/广告/非 published/线报局手建/空 source_url/价格差 >15% 均不删", async () => {
  await freshDb();
  const cjx8 = await seedPost({
    title: TITLE_A,
    price: 29.9,
    source_url: "https://cjx8.com/post/2307966",
  });
  const exempt = [
    await seedPost({ title: TITLE_A, price: 29.9, is_pinned: 1 }),
    await seedPost({ title: TITLE_A, price: 29.9, is_ad: 1 }),
    await seedPost({ title: TITLE_A, price: 29.9, status: "trash" }),
    await seedPost({ title: TITLE_A, price: 29.9, status: "draft" }),
    await seedPost({ title: TITLE_A, price: 29.9, source_name: "线报局" }),
    await seedPost({ title: TITLE_A, price: 29.9, source_url: "" }),
    await seedPost({ title: TITLE_A, price: 9.9 }),
    await seedPost({ title: "完全不同的商品标题 与前面无关 9.9元", price: 9.9 }),
  ];
  const totalBefore = await countRows("SELECT COUNT(*) AS c FROM posts");

  const result = await auto.runAutoDedupe();
  assert.equal(result.candidates, 0);
  assert.equal(result.deleted, 0);
  assert.equal(result.failed, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), totalBefore);
  for (const row of [cjx8, ...exempt]) {
    assert.equal(
      await countRows("SELECT COUNT(*) AS c FROM posts WHERE id = ?", [row.id]),
      1,
      `帖 #${row.id} 不应被删除`
    );
  }

  // 正对照：新来的普通重复帖会被删
  const normal = await seedPost({ title: TITLE_A, price: 29.9 });
  const second = await auto.runAutoDedupe();
  assert.equal(second.deleted, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts WHERE id = ?", [normal.id]), 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), totalBefore);
});

test("单轮删除上限 limit 与多候选：默认上限 200，limit 只删前 N 条，剩余下轮再删", async () => {
  await freshDb();
  await seedPost({ title: TITLE_A, price: 29.9, source_url: "https://cjx8.com/post/2307966" });
  await seedPost({ title: TITLE_B, price: 14.9, source_url: "https://cjx8.com/post/2307967" });
  await seedPost({ title: TITLE_A, price: 29.9 });
  await seedPost({ title: TITLE_B, price: 14.9 });

  const first = await auto.runAutoDedupe({ limit: 1 });
  assert.equal(first.candidates, 2);
  assert.equal(first.deleted, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 3);
  const rest = await auto.runAutoDedupe();
  assert.equal(rest.candidates, 1);
  assert.equal(rest.deleted, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
});

test("并发锁被占用：返回 throttled=true 且不删帖、不写节流标记", async () => {
  await freshDb();
  await seedPost({ title: TITLE_A, price: 29.9, source_url: "https://cjx8.com/post/2307966" });
  await seedPost({ title: TITLE_A, price: 29.9 });

  await withEnv({ AUTO_DEDUPE_ENABLED: "1" }, async () => {
    const release = lock.tryLock("auto-dedupe");
    assert.ok(release);
    try {
      const res = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS });
      assert.ok(res);
      assert.equal(res.throttled, true);
      assert.equal(res.deleted, 0);
      assert.equal(res.candidates, 0);
      assert.equal(res.scanned, 0);
      assert.equal(res.failed, 0);
      assert.equal(res.dryRun, false);
      assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
      assert.equal(
        await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
          auto.AUTO_DEDUPE_LAST_RUN_KEY,
        ]),
        0
      );
    } finally {
      release?.();
    }
    // 锁释放后同 nowMs 可以正常运行
    const after = await auto.runAutoDedupeIfDue({ nowMs: NOW_MS });
    assert.ok(after);
    assert.equal(after.throttled, undefined);
    assert.equal(after.deleted, 1);
  });
});

test("worker 路由挂载与新文件约束守卫（路由契约 / 不出现字面量域名）", () => {
  const route = fs.readFileSync(
    new URL("../src/app/api/worker/run/route.ts", import.meta.url),
    "utf8"
  );
  assert.equal(route.includes("if (body.autoDedupe) {"), true);
  assert.equal(
    route.includes('import { runAutoDedupe, runAutoDedupeIfDue } from "@/lib/auto-dedupe";'),
    true
  );
  assert.equal(route.includes("runAutoDedupe({"), true);
  assert.equal(route.includes("autoDedupe = await runAutoDedupeIfDue();"), true);
  assert.equal(
    route.includes(
      "return NextResponse.json({ results, autoReview, officialRank, huodongSync, autoDedupe });"
    ),
    true
  );
  const src = fs.readFileSync(new URL("../src/lib/auto-dedupe.ts", import.meta.url), "utf8");
  const literalDomain = ["cjx8", "com"].join(".");
  assert.equal(
    src.includes(literalDomain),
    false,
    "src/lib/auto-dedupe.ts 不得出现官方域名或该域名字面量（constraints 扫描 warn 规则）"
  );
});

test("删前 TOCTOU 复核（confirmAutoDedupeTarget）与扫描只计 published", async () => {
  await freshDb();
  const cjx8 = await seedPost({
    title: TITLE_A,
    price: 29.9,
    source_url: "https://cjx8.com/post/2307966",
  });
  const target = await seedPost({ title: TITLE_A, price: 29.9 });
  await seedPost({ title: TITLE_A, price: 29.9, status: "trash" });
  const index = buildCjx8DedupeIndex([
    { id: cjx8.id, title: TITLE_A, price: 29.9, source_url: "https://cjx8.com/post/2307966" },
  ]);

  // scanned 只统计 published（trash 不算），候选仅普通重复帖
  const dry = await auto.runAutoDedupe({ dryRun: true });
  assert.equal(dry.scanned, 2);
  assert.equal(dry.candidates, 1);

  // 状态未变：复核通过
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), true);
  // 扫描后被置顶 / 广告 / 下架 / 改标题 / 删除：复核一律拒绝
  await db.run("UPDATE posts SET is_pinned = 1 WHERE id = ?", [target.id]);
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), false);
  await db.run("UPDATE posts SET is_pinned = 0, is_ad = 1 WHERE id = ?", [target.id]);
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), false);
  await db.run("UPDATE posts SET is_ad = 0, status = 'trash' WHERE id = ?", [target.id]);
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), false);
  await db.run("UPDATE posts SET status = 'published', title = ? WHERE id = ?", [
    "完全不同的商品标题 与前面无关 9.9元",
    target.id,
  ]);
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), false);
  await db.run("DELETE FROM posts WHERE id = ?", [target.id]);
  assert.equal(await auto.confirmAutoDedupeTarget(target.id, index), false);
  // 官方来源帖自身永远不是删除目标
  assert.equal(await auto.confirmAutoDedupeTarget(cjx8.id, index), false);

  // 调用点契约：删除循环必须逐条经 confirmAutoDedupeTarget 复核
  const src = fs.readFileSync(new URL("../src/lib/auto-dedupe.ts", import.meta.url), "utf8");
  assert.equal(
    src.includes("if (!(await confirmAutoDedupeTarget(target.id, index))) continue;"),
    true
  );
  assert.equal(src.includes("if (matchCjx8DedupeIndex(row, index).length === 0) continue;"), false);
  assert.equal(
    src.includes("WHERE id = ? AND status = 'published'"),
    true,
    "TOCTOU 重读必须限定 status='published'"
  );
});
