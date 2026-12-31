/**
 * 调度策略纯函数（src/lib/schedule-policy.ts）回归测试：
 * intervalMinutesOf 下限口径、selectDueSources 到期/快通道/过滤/超期倍率排序、
 * computeFailingSources 连续失败判定与 lastError 截断。
 *
 * 纯函数零 DB 依赖，直接 import 即可，无需 DB_PATH / loader。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { stamp } from "../src/lib/format.ts";
import {
  computeFailingSources,
  intervalMinutesOf,
  selectDueSources,
  type DueSourceLike,
  type ScheduleSourceLike,
} from "../src/lib/schedule-policy.ts";

const MIN = 60_000;
const NOW_MS = Date.UTC(2026, 11, 31, 4, 0, 0);

/** 站点时区墙钟字符串：与 NOW_MS 相差 msAgo 毫秒（msAgo < 0 表示未来） */
function ts(msAgo: number): string {
  return stamp(new Date(NOW_MS - msAgo));
}

type Src = DueSourceLike & { name: string };

function src(over: Partial<Src> & { id: number }): Src {
  return {
    name: `源${over.id}`,
    url: "https://example.com/feed",
    type: "rss",
    interval_min: 30,
    last_run_at: null,
    is_active: 1,
    ...over,
  };
}

test("intervalMinutesOf：openapi 下限 1，普通源下限 5，非法/0/NaN 按 1 再夹下限", () => {
  const cases: Array<[ScheduleSourceLike, number, string]> = [
    [{ type: "openapi", interval_min: 0 }, 1, "openapi type + 0"],
    [{ type: "openapi", interval_min: null }, 1, "openapi type + null"],
    [{ type: "openapi", interval_min: 15 }, 15, "openapi type + 15"],
    [{ type: "openapi", interval_min: 0.5 }, 1, "openapi type + 0.5 向下取整后夹 1"],
    [{ type: "openapi", interval_min: -3 }, 1, "openapi type + 负数"],
    [{ type: "openapi", interval_min: Number.NaN }, 1, "openapi type + NaN"],
    [
      { type: "json", url: "https://cjx8.com/openapi/list", interval_min: 0 },
      1,
      "URL 含 /openapi/ + 0",
    ],
    [
      { type: "json", url: "https://cjx8.com/openapi/list", interval_min: 20 },
      20,
      "URL 含 /openapi/ + 20",
    ],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 0 }, 5, "普通源 + 0"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: null }, 5, "普通源 + null"],
    [
      { type: "rss", url: "https://example.com/feed", interval_min: undefined },
      5,
      "普通源 + undefined",
    ],
    [{ type: "rss", url: "https://example.com/feed", interval_min: Number.NaN }, 5, "普通源 + NaN"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 45 }, 45, "普通源 + 45"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 60 }, 60, "普通源 + 60"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 4 }, 5, "普通源 + 4 夹到 5"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 5 }, 5, "普通源 + 5"],
    [{ type: "rss", url: "https://example.com/feed", interval_min: 12.9 }, 12, "普通源向下取整"],
  ];
  for (const [input, want, label] of cases) {
    assert.equal(intervalMinutesOf(input), want, label);
  }
});

test("selectDueSources：到期 / 未到期（含 30 分钟边界）/ 空或非法 last_run_at 视为到期 / 停用排除", () => {
  const sources: Src[] = [
    src({ id: 1, interval_min: 30, last_run_at: ts(31 * MIN) }), // 到期，超期 31/30
    src({ id: 2, interval_min: 30, last_run_at: ts(29 * MIN) }), // 未到期
    src({ id: 3, interval_min: 30, last_run_at: ts(30 * MIN) }), // 恰好到期（>=）
    src({ id: 4, interval_min: 30, last_run_at: "" }), // 空 → 到期（Infinity）
    src({ id: 5, interval_min: 30, last_run_at: "not-a-timestamp" }), // 非法 → 到期（Infinity）
    src({ id: 6, interval_min: 30, last_run_at: ts(29 * MIN), is_active: 0 }), // 停用排除
    src({ id: 7, interval_min: 30, last_run_at: ts(999 * MIN), is_active: 0 }), // 停用排除
  ];
  const due = selectDueSources(sources, NOW_MS);
  assert.deepEqual(
    due.map((s) => s.id),
    [4, 5, 1, 3]
  );
  // 非到期源 id 2 不应出现
  assert.equal(
    due.some((s) => s.id === 2),
    false
  );
});

test("selectDueSources：openapi 分钟快通道未到间隔也始终到期，普通源仍受间隔约束", () => {
  const sources: Src[] = [
    src({
      id: 1,
      url: "https://x.test/openapi/feed",
      type: "json",
      interval_min: 60,
      last_run_at: ts(1 * MIN),
    }), // 快通道：始终到期，倍率 1/60
    src({
      id: 2,
      url: "https://x.test/api",
      type: "openapi",
      interval_min: 1,
      last_run_at: ts(90_000),
    }), // openapi type（URL 不含 /openapi/）：走 1 分钟下限，90 秒前跑过 → 到期，倍率 1.5
    src({ id: 3, url: "https://x.test/feed", type: "rss", interval_min: 60, last_run_at: ts(MIN) }), // 未到期
  ];
  const due = selectDueSources(sources, NOW_MS);
  assert.deepEqual(
    due.map((s) => s.id),
    [2, 1]
  );

  // 快通道 + interval_min=0（非法按 1 再夹 1）：10 秒前跑过仍然到期
  const fast = selectDueSources(
    [
      src({
        id: 9,
        url: "https://x.test/openapi/feed",
        type: "json",
        interval_min: 0,
        last_run_at: ts(10_000),
      }),
    ],
    NOW_MS
  );
  assert.deepEqual(
    fast.map((s) => s.id),
    [9]
  );
});

test("selectDueSources：urlIncludes / excludeUrlIncludes 过滤与 respectInterval:false 全量保序", () => {
  const sources: Src[] = [
    src({ id: 1, url: "https://a.test/openapi/list", last_run_at: "" }),
    src({ id: 2, url: "https://b.test/feed", last_run_at: ts(1 * MIN) }),
    src({ id: 3, url: "https://c.test/openapi/list", last_run_at: "", is_active: 0 }),
    src({ id: 4, url: "https://d.test/feed", last_run_at: "" }),
  ];

  const onlyOpenapi = selectDueSources(sources, NOW_MS, { urlIncludes: "/openapi/" });
  assert.deepEqual(
    onlyOpenapi.map((s) => s.id),
    [1]
  );

  const noOpenapi = selectDueSources(sources, NOW_MS, { excludeUrlIncludes: "/openapi/" });
  // id 2 未到期被间隔过滤；id 4 到期；id 3 停用被排除
  assert.deepEqual(
    noOpenapi.map((s) => s.id),
    [4]
  );

  // respectInterval:false：只做 active/URL 过滤并保持输入顺序（未到期的 id 2 也在内）
  const all = selectDueSources(sources, NOW_MS, {
    excludeUrlIncludes: "/openapi/",
    respectInterval: false,
  });
  assert.deepEqual(
    all.map((s) => s.id),
    [2, 4]
  );
  const allOrder = selectDueSources(sources, NOW_MS, { respectInterval: false });
  assert.deepEqual(
    allOrder.map((s) => s.id),
    [1, 2, 4]
  );
});

test("selectDueSources：按超期倍率降序，同倍率按 id 升序", () => {
  const sources: Src[] = [
    src({ id: 5, interval_min: 10, last_run_at: ts(20 * MIN) }), // 倍率 2.0
    src({ id: 2, interval_min: 10, last_run_at: ts(20 * MIN) }), // 倍率 2.0（同倍率 id 小者在前）
    src({ id: 9, interval_min: 30, last_run_at: ts(120 * MIN) }), // 倍率 4.0
    src({ id: 7, interval_min: 10, last_run_at: ts(35 * MIN) }), // 倍率 3.5
    src({ id: 8, interval_min: 30, last_run_at: null }), // 从未运行 → Infinity
    src({ id: 1, interval_min: 60, last_run_at: ts(1 * MIN) }), // 未到期
  ];
  const due = selectDueSources(sources, NOW_MS);
  assert.deepEqual(
    due.map((s) => s.id),
    [8, 9, 7, 2, 5]
  );
});

test("computeFailingSources：连续 3 次 error 命中，2 error + 1 ok 不命中，停用源排除", () => {
  const sources = [
    { id: 1, name: "源A", is_active: 1 },
    { id: 2, name: "源B", is_active: 1 },
    { id: 3, name: "源C", is_active: 1 },
    { id: 4, name: "源D", is_active: 1 },
    { id: 5, name: "源E", is_active: 0 },
    { id: 6, name: "源F", is_active: 1 },
    { id: 7, name: "源G", is_active: 1 },
  ];
  // 每个源的记录按新→旧排列（与 getRecentRunsBySource 的 id DESC 一致）；故意交错写入验证按源分组
  const runs = [
    { source_id: 1, error: "A-e3" },
    { source_id: 2, error: "B-e2" },
    { source_id: 5, error: "E-e3" },
    { source_id: 1, error: "A-e2" },
    { source_id: 3, error: "" }, // C 最新一条成功，后面 3 条 error 不算连续
    { source_id: 4, error: "D-e4" },
    { source_id: 2, error: "" }, // B-ok
    { source_id: 5, error: "E-e2" },
    { source_id: 1, error: "A-e1" },
    { source_id: 3, error: "C-e3" },
    { source_id: 4, error: "D-e3" },
    { source_id: 2, error: "B-e1" },
    { source_id: 5, error: "E-e1" },
    { source_id: 1, error: "" }, // A-ok
    { source_id: 3, error: "C-e2" },
    { source_id: 4, error: "D-e2" },
    { source_id: 4, error: "D-e1" },
    { source_id: 3, error: "C-e1" },
    { source_id: 4, error: "" }, // D-ok
    { source_id: 6, error: "" },
    { source_id: 6, error: null },
    { source_id: 6, error: "F-e2" },
    { source_id: 6, error: "F-e1" },
  ];
  const failing = computeFailingSources(sources, runs, 3);
  assert.deepEqual(failing, [
    { id: 1, name: "源A", consecutiveErrors: 3, lastError: "A-e3" },
    { id: 4, name: "源D", consecutiveErrors: 4, lastError: "D-e4" },
  ]);
  // 阈值放宽到 4 时只剩 D
  assert.deepEqual(
    computeFailingSources(sources, runs, 4).map((f) => f.id),
    [4]
  );
});

test("computeFailingSources：lastError 取最新一条非空 error 并截断到 200 字", () => {
  const long = "E".repeat(500);
  const sources = [{ id: 1, name: "长错误源", is_active: 1 }];
  const failing = computeFailingSources(
    sources,
    [
      { source_id: 1, error: long },
      { source_id: 1, error: "第二次" },
      { source_id: 1, error: "第一次" },
    ],
    3
  );
  assert.equal(failing.length, 1);
  assert.equal(failing[0].consecutiveErrors, 3);
  assert.equal(failing[0].lastError.length, 200);
  assert.equal(failing[0].lastError, "E".repeat(200));
});
