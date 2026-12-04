/**
 * CHANGELOG 解析器回归：/about 如今不再展示「最近更新」，但 parseChangelog
 * 仍是仓库内可复用工具，解析格式必须锁死，避免日后重新启用时静默退化。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { parseChangelog } = await import("../src/lib/changelog.ts");

test("parseChangelog：编号列表、加粗/代码/链接标记转成纯文本简介", () => {
  const raw = `# 变更记录

## v1.2.0（2026-11-20）

新增能力：

1. **第一项**：说明 A
2. 第二项，带 \`code\`
- 第三项 [链接](https://example.com)
* 第四项) 也应识别

## v1.1.0（2026-11-19）

1. 旧版本条目
`;
  const entries = parseChangelog(raw);
  assert.equal(entries.length, 1, "默认只取最新版本");
  assert.equal(entries[0].title, "v1.2.0（2026-11-20）");
  assert.deepEqual(entries[0].items, [
    "第一项：说明 A",
    "第二项，带 code",
    "第三项 链接",
    "第四项) 也应识别",
  ]);
});

test("parseChangelog：limit 控制版本数，空/无版本段返回空数组", () => {
  const raw = `## v2.0.0\n\n- A\n\n## v1.0.0\n\n- B\n`;
  assert.deepEqual(
    parseChangelog(raw, 2).map((e) => e.title),
    ["v2.0.0", "v1.0.0"]
  );
  assert.deepEqual(parseChangelog(""), []);
  assert.deepEqual(parseChangelog("# 变更记录\n\n没有版本段"), []);
});

test("parseChangelog：版本简介最多 6 条，跳过没有条目的空版本", () => {
  const raw = `## v3.0.0\n\n${Array.from({ length: 9 }, (_, i) => `- 第${i + 1}条`).join("\n")}\n\n## v2.0.0\n\n没有列表项，应被过滤\n`;
  const entries = parseChangelog(raw, 3);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].items.length, 6);
  assert.equal(entries[0].items[0], "第1条");
  assert.equal(entries[0].items[5], "第6条");
});

test("真实 CHANGELOG.md：能解析出最新版本的非空更新简介", () => {
  const raw = fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const entries = parseChangelog(raw);
  assert.ok(entries.length > 0, "CHANGELOG.md 必须含可解析的版本段");
  assert.match(entries[0].title, /^v\d+\.\d+\.\d+/);
  assert.ok(entries[0].items.length > 0, "最新版本必须有可展示的条目");
});

test("Docker 构建链：CHANGELOG.md 未被 .dockerignore 排除且 runner 会复制进镜像", () => {
  const ignore = fs.readFileSync(new URL("../.dockerignore", import.meta.url), "utf8");
  const ignored = ignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  assert.ok(
    !ignored.includes("CHANGELOG.md"),
    ".dockerignore 不得排除 CHANGELOG.md，否则 build 期读不到、Dockerfile COPY 源缺失"
  );
  const dockerfile = fs.readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY --from=builder \/app\/CHANGELOG\.md \.\/CHANGELOG\.md/);
});
