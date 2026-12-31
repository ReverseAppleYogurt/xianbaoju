import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * 软导航契约（经验录 121 章同型问题的漏网项）：
 * Next.js 同路由段参数变化（/c/a → /c/b、/p/1 → /p/2）是软导航，组件实例被复用，
 * useState(initial) / UI 态只在挂载时取值；必须给带内部状态的组件加语义 key 强制重建。
 * 删掉对应 key 或 rel 即本测试变红。
 */
const here = dirname(fileURLToPath(import.meta.url));

const channelPage = readFileSync(join(here, "../src/app/(site)/c/[slug]/page.tsx"), "utf8");
const postPage = readFileSync(join(here, "../src/app/(site)/p/[id]/page.tsx"), "utf8");

const adminFiles = [
  "comments/page.tsx",
  "sources/page.tsx",
  "channels/page.tsx",
  "layout.tsx",
  "page.tsx",
  "orders/page.tsx",
  "feedback/page.tsx",
] as const;

test("频道页软导航：Ranking 带 channel 语义 key，/c/a → /c/b 时右栏热门按频道重建", () => {
  const anchor = "<Ranking key={`channel|${channel.slug}`}";
  assert.ok(
    channelPage.includes(anchor),
    "c/[slug]/page.tsx 的 <Ranking> 缺少 key={`channel|${channel.slug}`}：软导航复用组件会显示上一频道热门"
  );
});

test("帖子页软导航：两个 CopyButton + ShareBar + PostShareExtras 共 4 处带 post 语义 key", () => {
  const anchor = "key={`post|${post.id}`}";
  const count = postPage.split(anchor).length - 1;
  assert.ok(
    count >= 4,
    `p/[id]/page.tsx 仅 ${count} 处 "${anchor}"（需 ≥4：CopyButton×2 + ShareBar + PostShareExtras），软导航会残留 copied/qrOpen 等旧 UI 态`
  );
});

test('admin 后台：每个 target="_blank" 链接同标签都带 noopener/noreferrer rel（全站口径）', () => {
  for (const relPath of adminFiles) {
    const text = readFileSync(join(here, `../src/app/admin/(protected)/${relPath}`), "utf8");
    const targetCount = text.split('target="_blank"').length - 1;
    assert.ok(
      targetCount > 0,
      `admin/${relPath} 应存在 target="_blank" 用例锚点（文件被大改时请同步本契约）`
    );
    // 抓出所有含 target="_blank" 的完整标签（可跨行），逐个要求 rel
    const tags = text.match(/<[a-zA-Z][^>]*target="_blank"[^>]*>/g) ?? [];
    assert.equal(
      tags.length,
      targetCount,
      `admin/${relPath} 存在未被标签匹配捕获的 target="_blank"（标签结构异常），共 ${targetCount} 处`
    );
    for (const tag of tags) {
      assert.match(
        // prettier 可能把属性折行（target 与 rel 之间出现换行+缩进），用 \s+ 兼容同行与跨行两种排版
        tag,
        /target="_blank"\s+rel="[^"]*(?:noopener|noreferrer)[^"]*"/,
        `admin/${relPath} 的 target="_blank" 标签缺少 rel（noopener）：${tag.trim()}`
      );
    }
  }
});
