/**
 * eng-perf-web-huodong 回归：
 * ① .gitignore 里 Playwright 产物路径去重后只出现一次（治理卫生）；
 * ② runHuodongSyncIfDue 的 tryLock 互斥：锁被占时二调返回 throttled，不重跑；
 * ③ 节流标记持久化：apply 跑完一轮后 huodong_sync:last_run 写进 channels_meta，
 *    且间隔内二调直接跳过（重启后靠持久标记节流，进程内缓存只是加速层）；
 * ④ worker 路由源码契约：自动通道必须显式 apply=true（dry-run 不写持久标记，
 *    持久节流在 worker 上会失效）。
 * DB 用独立临时库（与 post-filters-db.test.ts 同款先例），不碰生产库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { parseStamp, stamp } from "../src/lib/format.ts";
import { tryLock } from "../src/lib/lock.ts";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type HuodongModule = typeof import("../src/lib/huodong-sync.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-huodong-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let huodong: HuodongModule;

test(".gitignore：Playwright 产物路径各只出现一次", () => {
  const raw = fs.readFileSync(path.join(import.meta.dirname, "..", ".gitignore"), "utf8");
  for (const entry of ["# Playwright", "test-results/", "playwright-report/", "blob-report/"]) {
    const count = raw.split(entry).length - 1;
    assert.equal(count, 1, `${entry} 应只出现一次，实际 ${count} 次`);
  }
});

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  process.env.HUODONG_SYNC_ENABLED = "1";
  delete process.env.HUODONG_SYNC_INTERVAL_MIN; // 默认 360 分钟，判定口径不因测试漂移
  delete process.env.TB_ACTIVITY_URLS;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  huodong = await import("../src/lib/huodong-sync.ts");
  huodong.resetHuodongSyncThrottleForTest();
});

after(async () => {
  delete process.env.HUODONG_SYNC_ENABLED;
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("tryLock：锁被占时二调返回 throttled，不重跑", async () => {
  const release = tryLock("huodong-sync");
  assert.ok(release, "测试前置：应能抢到 huodong-sync 锁");
  try {
    const result = await huodong.runHuodongSyncIfDue({ apply: true });
    assert.ok(result, "锁被占时应返回占位结果而不是 null");
    assert.equal(result.throttled, true, "重叠触发必须带 throttled 标记");
    assert.equal(result.applied, false);
    assert.equal(result.plan.length, 0, "throttled 结果不得携带任何计划条目");
    const row = await db.one<{ v: string }>(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
      huodong.HUODONG_SYNC_LAST_RUN_KEY,
    ]);
    assert.ok(!row?.v, "throttled 轮次不得写节流标记");
  } finally {
    release();
  }
});

test("apply 跑完后 huodong_sync:last_run 写入 channels_meta，间隔内二调节流", async () => {
  const result = await huodong.runHuodongSyncIfDue({
    apply: true,
    // 显式置空联盟配置：三平台各自记 skipped，不外呼网关，只验证标记落库
    deps: { jd: { config: null }, pdd: { config: null } },
  });
  assert.ok(result, "首轮应真正执行");
  assert.notEqual(result.throttled, true);
  assert.equal(result.applied, true);

  const row = await db.one<{ v: string }>(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
    huodong.HUODONG_SYNC_LAST_RUN_KEY,
  ]);
  assert.ok(row?.v, "apply 一轮后必须持久化节流标记");
  const last = parseStamp(row!.v);
  assert.ok(
    last instanceof Date && Number.isFinite(last.getTime()),
    `标记必须是可解析的时间戳，实际：${row!.v}`
  );
  const drift = Math.abs(last.getTime() - Date.now());
  assert.ok(drift < 10 * 60_000, `标记时间应接近当前时刻，偏差 ${drift}ms`);

  // 间隔内二调：持久标记命中 → 直接跳过，不写新标记
  const second = await huodong.runHuodongSyncIfDue({ apply: true });
  assert.equal(second, null, "间隔内的二调应因持久标记返回 null");
  const rowAgain = await db.one<{ v: string }>(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
    huodong.HUODONG_SYNC_LAST_RUN_KEY,
  ]);
  assert.equal(rowAgain?.v, row?.v, "跳过轮不得刷新标记时间");
  assert.ok(stamp(last) === row?.v, "标记格式与 stamp() 口径一致");
});

test("worker 路由契约：自动通道必须 apply=true 真正落库（dry-run 不写持久标记）", () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, "..", "src", "app", "api", "worker", "run", "route.ts"),
    "utf8"
  );
  assert.match(
    source,
    /huodongSync = await runHuodongSyncIfDue\(\{ apply: true \}\);/,
    "worker 唯一自动通道不得退回 dry-run：runHuodongSyncIfDue 必须显式传 apply: true"
  );
});

test("锁在 run 结束后释放：越间隔的二调真正执行而不是再次 throttled", async () => {
  // 清掉上一用例留下的持久标记，让节流判定完全由进程内状态控制
  await db.one(`DELETE FROM channels_meta WHERE k = ?`, [huodong.HUODONG_SYNC_LAST_RUN_KEY]);
  huodong.resetHuodongSyncThrottleForTest();
  const first = await huodong.runHuodongSyncIfDue({
    // dry-run：不写持久标记，节流只存在于进程内，便于下一步复位
    deps: { jd: { config: null }, pdd: { config: null } },
  });
  assert.ok(first, "首轮应真正执行");
  assert.notEqual(first.throttled, true, "首轮不得是 throttled 占位");
  // 复位进程内节流，模拟「越过间隔的下一轮」；此时唯一拦截只剩锁本身
  huodong.resetHuodongSyncThrottleForTest();
  const second = await huodong.runHuodongSyncIfDue({
    deps: { jd: { config: null }, pdd: { config: null } },
  });
  assert.ok(second, "锁必须已释放：越间隔二调应真正执行而不是再次 throttled");
  assert.notEqual(second.throttled, true, "二调不得再次返回 throttled 占位");
});
