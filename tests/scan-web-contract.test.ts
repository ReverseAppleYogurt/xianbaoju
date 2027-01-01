import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// 2027-01-01 扫描修复契约（源码文本断言，回退对应加固即红）：
// W1 验证码退避 subject 不再由用户输入控制：评论用登录用户 id（匿名 undefined），反馈不再传 contact。
// W2 搜索页 q 统一 trim + 截断 40 字（metadata 与页面组件同口径，与 queries 侧一致）。
// W3 频道页 rankPosts / getActiveAds / getPlatforms 异常降级为空数组，listPosts 保持裸调用。
// W4 feed.tsx 卸载 cleanup 释放 toast / pill / 已读同步三个定时器。
const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

const COMMENT_ACTION = "src/app/(site)/p/[id]/actions.ts";
const FEEDBACK_ACTION = "src/app/(site)/feedback/actions.ts";
const SEARCH_PAGE = "src/app/(site)/search/page.tsx";
const CHANNEL_PAGE = "src/app/(site)/c/[slug]/page.tsx";
const FEED = "src/components/feed.tsx";

test("W1：评论退避 subject 只取登录用户 id，作者昵称不参与", () => {
  const src = read(COMMENT_ACTION);
  // 先取服务端会话用户，再把 user?.id 交给门禁（匿名用户为 undefined）
  assert.match(
    src,
    /const user = await currentUser\(\);\s*\n\s*const human = await requireHumanVerification\(formData, ip, user\?\.id\)/
  );
  // 绝不能再把用户可填的 author 昵称作为 subject 传入
  assert.doesNotMatch(src, /requireHumanVerification\([^)]*\bauthor\b/);
  assert.doesNotMatch(src, /requireHumanVerification\(formData, ip,\s*fields/);
  // 只有一处门禁调用，且带 subject 的那次必须是 user?.id
  const calls = src.match(/requireHumanVerification\(/g) ?? [];
  assert.equal(calls.length, 1, "评论 action 只应有一处 requireHumanVerification 调用");
  const callLine = src.split("\n").find((line) => /requireHumanVerification\(/.test(line)) ?? "";
  assert.match(callLine, /requireHumanVerification\(formData, ip, user\?\.id\)/);
});

test("W1：反馈退避不再传 contact，仅按 IP 维度", () => {
  const src = read(FEEDBACK_ACTION);
  assert.match(src, /const human = await requireHumanVerification\(formData, ip\);/);
  assert.doesNotMatch(src, /requireHumanVerification\([^)]*\bcontact\b/);
  // 唯一调用点必须正好两参（formData, ip）
  const callLines = src.split("\n").filter((line) => /requireHumanVerification\(/.test(line));
  assert.equal(callLines.length, 1, "反馈 action 只应有一处 requireHumanVerification 调用");
  assert.match(callLines[0], /requireHumanVerification\(formData, ip\);$/);
  // contact 仍正常作为反馈内容落库（只是不再参与退避）
  assert.match(src, /contact,\s*\n\s*pageUrl,/);
});

test("W2：搜索页 metadata 与页面组件统一 trim + slice(0, 40)", () => {
  const src = read(SEARCH_PAGE);
  const exact = src.match(/const q = \(rawQ \?\? ""\)\.trim\(\)\.slice\(0, 40\);/g) ?? [];
  assert.equal(exact.length, 2, "generateMetadata 与 SearchPage 都必须截断到 40 字");
  // 不允许残留未截断的旧口径
  assert.doesNotMatch(src, /const q = \(rawQ \?\? ""\)\.trim\(\);/);
  // 两处都在各自的 rawQ 之后立即计算，顺序：generateMetadata 一处、页面组件一处
  const firstIdx = src.indexOf('const q = (rawQ ?? "").trim().slice(0, 40);');
  const secondIdx = src.lastIndexOf('const q = (rawQ ?? "").trim().slice(0, 40);');
  const metadataIdx = src.indexOf("export async function generateMetadata");
  const defaultIdx = src.indexOf("export default async function SearchPage");
  assert.ok(metadataIdx > -1 && defaultIdx > metadataIdx, "generateMetadata / SearchPage 均存在");
  assert.ok(firstIdx > metadataIdx && firstIdx < defaultIdx, "generateMetadata 内有截断");
  assert.ok(secondIdx > defaultIdx, "SearchPage 内有截断");
  // 与 queries 侧口径一致（只读校验，不改 queries.ts）
  const queries = read("src/lib/queries.ts");
  assert.match(queries, /const q = \(opts\.q \?\? ""\)\.trim\(\)\.slice\(0, 40\);/);
});

test("W3：频道页 rank/ads/platforms 降级为空数组，listPosts 保持裸调用", () => {
  const src = read(CHANNEL_PAGE);
  // 锚定列表查询所在的 Promise.all（前面还有 params/searchParams 的 Promise.all，不能用首个匹配）
  const rankAnchor = src.indexOf('rankPosts("1h")');
  assert.ok(rankAnchor > -1, "频道页 rankPosts 调用必须存在");
  const start = src.lastIndexOf("await Promise.all([", rankAnchor);
  assert.ok(start > -1, "频道页 Promise.all 必须存在");
  const end = src.indexOf("]);", rankAnchor);
  assert.ok(end > start, "Promise.all 收尾必须存在");
  const block = src.slice(start, end + 3);

  assert.match(block, /rankPosts\("1h"\)\.catch\(\(\) => \[\]\)/);
  assert.match(block, /getActiveAds\(\)\.catch\(\(\) => \[\]\)/);
  assert.match(block, /getPlatforms\(\)\.catch\(\(\) => \[\]\)/);
  // 信息流保持裸调用（失败交给错误边界），与首页口径一致
  assert.match(
    block,
    /listPosts\(\{ slug, page, filters, includeExpired: filters\.showExpired \}\),/
  );
  assert.doesNotMatch(block, /listPosts\([^)]*\)\.catch/);
  // 订阅规则查询仍为登录后条件式，不带降级兜底
  assert.match(
    block,
    /user \? findPushRule\(user\.id, "channel", channel\.slug\) : Promise\.resolve\(null\)/
  );
  // 裸 rankPosts / getActiveAds / getPlatforms 一律不得残留
  assert.doesNotMatch(block, /^\s*rankPosts\("1h"\),\s*$/m);
  assert.doesNotMatch(block, /^\s*getActiveAds\(\),\s*$/m);
  assert.doesNotMatch(block, /^\s*getPlatforms\(\),\s*$/m);
});

test("W4：feed.tsx 卸载 cleanup 清理 toast/pill/已读同步定时器", () => {
  const src = read(FEED);
  // 三个 ref 仍为 setTimeout 句柄且初值 null（确认 ref 类型未变）
  assert.match(src, /const toastTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/);
  assert.match(src, /const pillTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/);
  assert.match(src, /const syncTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\);/);

  const anchor = src.indexOf("cancelAnimationFrame(tipRaf.current)");
  assert.ok(anchor > -1, "卸载 cleanup 锚点必须存在");
  const cleanupStart = src.lastIndexOf("return () => {", anchor);
  assert.ok(cleanupStart > -1, "cleanup 返回函数必须存在");
  const cleanupEnd = src.indexOf("};", anchor);
  assert.ok(cleanupEnd > anchor, "cleanup 收尾必须存在");
  const cleanup = src.slice(cleanupStart, cleanupEnd + 2);

  assert.match(cleanup, /clearTimeout\(toastTimer\.current\)/);
  assert.match(cleanup, /clearTimeout\(pillTimer\.current\)/);
  assert.match(cleanup, /clearTimeout\(syncTimer\.current\)/);
  assert.match(cleanup, /toastTimer\.current = null/);
  assert.match(cleanup, /pillTimer\.current = null/);
  assert.match(cleanup, /syncTimer\.current = null/);
  // 原有 rAF / 长按清理不得被删
  assert.match(cleanup, /cancelAnimationFrame\(tipRaf\.current\)/);
  assert.match(cleanup, /clearTimeout\(pressTimer\.current\)/);
});
