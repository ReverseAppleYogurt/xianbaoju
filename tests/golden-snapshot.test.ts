/**
 * 黄金快照（Level 1「基准快照 + diff 阻断」）。
 *
 * 目的：把「固定输入 → 完整输出」冻结在库内，任何解析口径的漂移都会失败，
 * 而不是靠人记得「上次输出长什么样」。覆盖采集合成链路里两个最容易被顺手改坏的纯函数：
 *   - src/lib/jd-union.ts     parseJdShortLinks   正文里到底认哪些京东链接
 *   - src/lib/post-images.ts  extractImages / extractStorableImages / 判定谓词
 *
 * 约定：
 *   - tests/golden/cases.json     输入样本，人工维护（改它等于改口径）
 *   - tests/golden/expected.json  黄金输出，只允许人类重新生成并 review diff
 *   - 重新生成：GOLDEN_UPDATE=1 node --experimental-strip-types --test tests/golden-snapshot.test.ts
 *
 * 为什么不做「自动更新快照」的默认行为：默认自动更新会把回归变绿，等于删测试。
 *
 * #41 第 5 项纵深防御（2026-11-29 用户批准）：CI runner 上（CI=true，GitHub Actions
 * 自动注入）即使被注入 GOLDEN_UPDATE=1 也禁止重写 expected.json，防止有人用环境变量
 * 把快照漂移洗绿。人工本机生成不受影响（本机无 CI 变量），仍须 review diff 后提交。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseJdShortLinks } from "../src/lib/jd-union.ts";
import {
  extractImages,
  extractStorableImages,
  isStorableImage,
  isUsableImage,
} from "../src/lib/post-images.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_PATH = join(HERE, "golden", "cases.json");
const EXPECTED_PATH = join(HERE, "golden", "expected.json");
// CI 环境禁止 UPDATE：即使 workflow/依赖误设 GOLDEN_UPDATE=1，也不能在 runner 上
// 重写黄金基线（那会把代码回归洗成绿色快照）。人工本机生成仍允许。
const UPDATE = process.env.GOLDEN_UPDATE === "1" && !process.env.CI;
const UPDATE_BLOCKED_BY_CI = process.env.GOLDEN_UPDATE === "1" && !!process.env.CI;

type GoldenFn = "parseJdShortLinks" | "extractStorableImages" | "extractImages" | "imagePredicates";

type GoldenCase = {
  id: string;
  fn: GoldenFn;
  content?: string;
  html?: string;
  baseUrl?: string;
  limit?: number;
  urls?: string[];
};

type ExpectedDoc = { version: number; note?: string; snapshots: Record<string, unknown> };

/** 支持 `$REPEAT(n,text)` 前缀：用于构造 2 万字符截断边界，不必在 JSON 里堆空格。 */
function expandRepeat(value: string): string {
  const match = /^\$REPEAT\((\d+),([\s\S]*?)\)/.exec(value);
  if (!match) return value;
  const text = match[2].repeat(Number(match[1]));
  return text + value.slice(match[0].length);
}

function run(target: GoldenCase): unknown {
  const baseUrl = target.baseUrl ?? "https://xianbao.invalid/p/0";
  switch (target.fn) {
    case "parseJdShortLinks":
      return parseJdShortLinks(expandRepeat(target.content ?? ""));
    case "extractStorableImages":
      return extractStorableImages(expandRepeat(target.html ?? ""), baseUrl, target.limit ?? 9);
    case "extractImages":
      return extractImages(expandRepeat(target.html ?? ""), baseUrl, target.limit ?? 9);
    case "imagePredicates":
      return (target.urls ?? []).map((url) => ({
        url,
        usable: isUsableImage(url),
        storable: isStorableImage(url),
      }));
    default:
      throw new Error(`未知用例类型：${String(target.fn)}`);
  }
}

function brief(value: unknown): string {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 只报第一处差异，够定位就行；不打印整份快照，避免日志淹没结论。 */
function firstDiff(expected: unknown, actual: unknown, path = "$"): string | null {
  if (expected === actual) return null;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const len = Math.max(expected.length, actual.length);
    for (let i = 0; i < len; i += 1) {
      const diff = firstDiff(expected[i], actual[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of keys) {
      const diff = firstDiff(expected[key], actual[key], `${path}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${path} 期望 ${brief(expected)}，实际 ${brief(actual)}`;
}

const casesDoc = JSON.parse(readFileSync(CASES_PATH, "utf8")) as { cases?: GoldenCase[] };
const cases = casesDoc.cases ?? [];
const expectedDoc: ExpectedDoc = existsSync(EXPECTED_PATH)
  ? (JSON.parse(readFileSync(EXPECTED_PATH, "utf8")) as ExpectedDoc)
  : { version: 1, snapshots: {} };

const actualSnapshots: Record<string, unknown> = {};
for (const target of cases) actualSnapshots[target.id] = run(target);

if (UPDATE) {
  const doc: ExpectedDoc = {
    version: 1,
    note: "黄金输出，禁止手改。由 tests/golden-snapshot.test.ts 在 GOLDEN_UPDATE=1 下生成，人类 review diff 后提交。",
    snapshots: actualSnapshots,
  };
  writeFileSync(EXPECTED_PATH, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  console.warn(
    `[golden] 已重写 ${EXPECTED_PATH}：本模式仅供人类使用，必须 review diff 后随提交入库。`
  );
}

test("黄金快照：CI 环境禁止 GOLDEN_UPDATE 洗绿", () => {
  // #41 第 5 项：若 CI=true 且注入了 GOLDEN_UPDATE=1，必须明确失败而不是静默放行，
  // 否则运维会误以为快照已更新、实际跑的是旧基线，掩盖代码回归。
  assert.equal(
    UPDATE_BLOCKED_BY_CI,
    false,
    "CI 环境禁止 GOLDEN_UPDATE=1：请在人工本机重新生成 expected.json 并 review diff 后提交"
  );
});

test("黄金快照：用例 id 唯一", () => {
  const ids = cases.map((target) => target.id);
  const duplicated = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicated, [], "cases.json 存在重复 id");
});

for (const target of cases) {
  test(`黄金快照 ${target.fn} / ${target.id}`, () => {
    if (UPDATE) return;
    const expected = expectedDoc.snapshots?.[target.id];
    assert.ok(
      expected !== undefined,
      `缺少黄金输出 case=${target.id}：请由人类运行 GOLDEN_UPDATE=1 生成后 review 提交`
    );
    const diff = firstDiff(expected, actualSnapshots[target.id]);
    assert.equal(
      diff,
      null,
      `黄金快照漂移 case=${target.id} ${diff ?? ""}；若确属预期变更，人工运行 GOLDEN_UPDATE=1 并 review diff`
    );
  });
}

test("黄金快照：expected.json 没有孤儿用例", () => {
  if (UPDATE) return;
  const known = new Set(cases.map((target) => target.id));
  const orphans = Object.keys(expectedDoc.snapshots ?? {})
    .filter((id) => !known.has(id))
    .sort();
  assert.deepEqual(
    orphans,
    [],
    "expected.json 里有 cases.json 已删除的用例：要删快照请人工重新生成，避免快照无限膨胀"
  );
});
