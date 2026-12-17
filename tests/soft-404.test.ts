import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const proxySource = fs.readFileSync(path.join(process.cwd(), "src", "proxy.ts"), "utf8");

test("代理层提前拦截不存在/未发布的帖子 id", () => {
  // 同步判定必须挂在 globalThis（dev 热更新后不会持有旧句柄）
  assert.match(proxySource, /__zhxbProxyDb/);
  assert.match(proxySource, /SELECT 1 FROM posts WHERE id = \? AND status = \?/);
  assert.match(proxySource, /"published"/);
  assert.match(proxySource, /if \(matched && !publishedPostExists\(Number\(postId\)\)\)/);
  assert.match(
    proxySource,
    /return applyCspHeaders\(hardNotFound\(req, requestHeaders\), policy\);/
  );
  // proxy 仍保持同步签名，CSP / admin gate / 统计逻辑不受牵连
  assert.match(proxySource, /export function proxy\(req: NextRequest\)/);
  assert.doesNotMatch(proxySource, /export async function proxy\(/);
});

test("published 过滤只认已发布帖，草稿与不存在 id 一律不命中", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY, status TEXT NOT NULL)");
    db.prepare("INSERT INTO posts (id, status) VALUES (?, ?)").run(1, "published");
    db.prepare("INSERT INTO posts (id, status) VALUES (?, ?)").run(2, "draft");
    const exists = (id: number) =>
      Boolean(db.prepare("SELECT 1 FROM posts WHERE id = ? AND status = ?").get(id, "published"));
    assert.equal(exists(1), true);
    assert.equal(exists(2), false);
    assert.equal(exists(999999), false);
  } finally {
    db.close();
  }
});

test("代理层在流式开始前拦截非法 /rank/:window：真 404 + noindex 并记录安全事件", () => {
  assert.ok(
    proxySource.includes("const rankMatched = /^\\/rank\\/([^/]+)\\/?$/.exec(pathname);"),
    "必须独立解析 /rank/:window"
  );
  assert.ok(proxySource.includes("/^(?:1h|3h|6h)$/"), "合法窗口只允许 1h/3h/6h");
  assert.match(
    proxySource,
    /if \(rankMatched && !RANK_WINDOW_RE\.test\(rankMatched\[1\]\)\)\s*\{[\s\S]*?recordSecEvent\(req, pathname, "bad_rank_window"\);[\s\S]*?applyCspHeaders\(hardNotFoundNoIndex\(req, requestHeaders\), policy\)/
  );
  const badIdx = proxySource.indexOf('recordSecEvent(req, pathname, "bad_rank_window")');
  const nextIdx = proxySource.indexOf(
    "NextResponse.next({ request: { headers: requestHeaders } })"
  );
  assert.ok(badIdx > 0 && badIdx < nextIdx, "非法排行窗口必须在开始流式响应之前早退");
});

test("SearchBox 失焦/输入竞态：cleanup 与 onBlur 中止请求，迟到响应按序号与焦点丢弃", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "search-box.tsx"),
    "utf8"
  );
  assert.match(source, /const seqRef = useRef\(0\)/);
  assert.match(source, /const focusedRef = useRef\(false\)/);
  // cleanup：清 timer、作废序号、中止在途请求
  const timerIdx = source.indexOf("const timer = setTimeout");
  const cleanupIdx = source.indexOf("return () => {", timerIdx);
  assert.ok(timerIdx > 0 && cleanupIdx > timerIdx, "应保留 effect cleanup");
  const cleanupEnd = source.indexOf("};", cleanupIdx);
  const cleanup = source.slice(cleanupIdx, cleanupEnd);
  assert.match(cleanup, /clearTimeout\(timer\)/);
  assert.match(cleanup, /seqRef\.current \+= 1/);
  assert.match(cleanup, /ctrl\.abort\(\)/);
  // onBlur：同步失焦标记 + 作废序号 + abort
  const blurIdx = source.indexOf("onBlur={() => {");
  assert.ok(blurIdx > 0, "应保留 onBlur 处理");
  const blur = source.slice(blurIdx, source.indexOf("}}", blurIdx) + 2);
  assert.match(blur, /focusedRef\.current = false/);
  assert.match(blur, /seqRef\.current \+= 1/);
  assert.match(blur, /abortRef\.current\?\.abort\(\)/);
  // 请求返回与 json 解析后都要校验，迟到响应不得 setItems/setOpen
  assert.match(source, /const stale = \(\) =>/, "应定义 stale 校验");
  assert.ok(
    (source.match(/if \(stale\(\)\) return;/g) ?? []).length >= 2,
    "fetch 返回与 json 解析后都必须校验是否过期"
  );
  assert.match(
    source,
    /controller\.signal\.aborted\s*\|\|\s*seq !== seqRef\.current\s*\|\|\s*!focusedRef\.current/
  );
  // 选择逻辑不得被破坏：mousedown + preventDefault 仍然保留
  assert.match(source, /e\.preventDefault\(\);\s*go\(text\);/);
});

test("Ranking 错误态：非 ok/缺 items 不写缓存，重试清缓存，列表带 aria-busy", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "ranking.tsx"),
    "utf8"
  );
  assert.match(source, /if \(!r\.ok\) throw new Error/, "非 2xx 必须抛错进错误态");
  assert.match(source, /!Array\.isArray\(data\?\.items\)/, "items 缺失/非数组不得当空数组写入");
  assert.doesNotMatch(source, /data\.items \?\? \[\]/, "不得把缺失 items 兜底成 [] 写缓存");
  assert.match(source, /delete cache\.current\[tab\]/, "重试必须清除当前 tab 缓存");
  assert.match(source, /const \[reloadToken, setReloadToken\] = useState\(0\)/);
  assert.match(source, /onClick=\{retry\}/);
  assert.match(source, /排行加载失败/);
  assert.match(source, /aria-busy=\{loading\}/);
  for (const cls of [
    'className="panel"',
    'className="panel-head"',
    'className="tabs"',
    'className="rank-list"',
  ]) {
    assert.ok(source.includes(cls), `既有布局类名不可丢：${cls}`);
  }
});
