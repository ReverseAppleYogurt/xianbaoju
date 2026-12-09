/**
 * 存量回填的「按链接行」覆盖与归一化幂等：临时库 + 假的 convertAffiliateLinks，
 * 不联网、不需要任何联盟凭据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(root, "tests", "support", "affiliate-backfill-mock.mjs");

const RESULTS = [
  {
    rawUrl: "https://item.jd.com/111.html?utm_source=fresh&spm=abc",
    status: "converted",
    targetUrl: "https://item.jd.com/promoted-111.html",
    label: "去京东购买",
    provider: "jd",
  },
  {
    rawUrl: "https://item.jd.com/222.html",
    status: "converted",
    targetUrl: "https://item.jd.com/promoted-222.html",
    label: "去京东购买",
    provider: "jd",
  },
];

test("回填：部分已转帖仍进候选，归一化 raw_url 命中已转行则跳过，其余原地升级", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-"));
  const dbPath = path.join(dir, "test.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'published'
    );
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      raw_url TEXT NOT NULL,
      target_url TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '直达链接',
      clicks INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT ''
    );
  `);
  const sourceUrl = "https://source.example.com/link/9";
  db.prepare("INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)").run(
    1,
    "部分已转的帖子",
    "https://item.jd.com/111.html?utm_source=old\nhttps://item.jd.com/222.html",
    sourceUrl
  );
  const optsPath = path.join(dir, "opts.jsonl");
  db.prepare(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    1,
    "https://item.jd.com/111.html",
    "https://item.jd.com/already-mine.html",
    "去京东购买",
    "jd"
  );
  db.prepare(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, ?, ?)`
  ).run(1, "https://item.jd.com/222.html", "https://item.jd.com/222.html", "直达链接", "");
  db.close();

  const run = () => {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--experimental-test-module-mocks",
        runner,
        "--apply",
        "--limit",
        "50",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: dbPath,
          MOCK_AFFILIATE_RESULTS: JSON.stringify(RESULTS),
          MOCK_AFFILIATE_OPTS_OUT: optsPath,
        },
        encoding: "utf8",
      }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };

  const first = run();
  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    optsLines.some(
      (opts) =>
        Array.isArray(opts.sourceUrls) &&
        opts.sourceUrls.includes(sourceUrl) &&
        Array.isArray(opts.extraUrls) &&
        opts.extraUrls.includes(sourceUrl)
    ),
    "回填必须把 posts.source_url 传给 convertAffiliateLinks"
  );
  assert.match(first, /#1 \[jd\]/, "部分已转的帖子必须仍被选中");
  assert.match(first, /converted=1 .*duplicate=1/, "归一化后已转的行应跳过");
  assert.match(first, /写入=1/);
  assert.doesNotMatch(first, /already-mine|appSecret|appKey/, "输出不能泄漏已存链或密钥");

  const verify = new Database(dbPath, { readonly: true });
  const links = verify
    .prepare("SELECT id, raw_url, target_url, provider FROM post_links ORDER BY id")
    .all();
  verify.close();
  assert.equal(links.length, 2, "原地升级，不能插入第二行");
  assert.equal(links[0].target_url, "https://item.jd.com/already-mine.html", "已转的行不能被覆盖");
  assert.equal(links[1].target_url, "https://item.jd.com/promoted-222.html");
  assert.equal(links[1].provider, "jd");

  const second = run();
  assert.match(second, /converted=0 .*duplicate=2/, "二次运行必须完全幂等");
  assert.match(second, /写入=0/);

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
