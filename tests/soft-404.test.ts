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
