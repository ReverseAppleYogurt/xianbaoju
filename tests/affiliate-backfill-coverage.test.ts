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

test("回填：正文相对 /link/<id> 按 source_url origin 还原进 extraUrls，sourceUrls 仍只含 source_url", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-rel-"));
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
  const sourceUrl = "https://source.example.com/post/42";
  db.prepare("INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)").run(
    1,
    "含相对中转页的帖子",
    [
      "点此下单 /link/123",
      "备用 /go/456?from=text",
      "绝对同源 https://source.example.com/link/789",
      "外链 https://evil.example.com/go/999",
    ].join("\n"),
    sourceUrl
  );
  db.close();

  const optsPath = path.join(dir, "opts.jsonl");
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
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

  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(optsLines.length, 1, "默认 dry-run 也应把候选传给 convertAffiliateLinks");
  const opts = optsLines[0];
  assert.deepEqual(opts.sourceUrls, [sourceUrl], "sourceUrls 仍只含 source_url");
  assert.deepEqual(opts.extraUrls, [
    sourceUrl,
    "https://source.example.com/link/123",
    "https://source.example.com/go/456?from=text",
    "https://source.example.com/link/789",
  ]);
  assert.doesNotMatch(result.stdout, /evil\.example\.com|appSecret|appKey/);
  assert.match(result.stdout, /dry-run，未写库/, "dry-run 默认只读语义保持不变");
});

test("回填：source_url 自身是中转页不重复计数，无效 origin 退回只传 source_url 的行为", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-origin-"));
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
  const selfRedirect = "https://source.example.com/link/9";
  db.prepare("INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)").run(
    1,
    "自身即中转页",
    "详情 /link/9 备用 /go/10",
    selfRedirect
  );
  db.prepare("INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)").run(
    2,
    "无有效 origin",
    "详情 /link/11",
    ""
  );
  db.close();

  const optsPath = path.join(dir, "opts.jsonl");
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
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

  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(optsLines.length, 2);
  const selfOpts = optsLines.find((o) => o.postId === 1);
  const noOriginOpts = optsLines.find((o) => o.postId === 2);
  assert.deepEqual(selfOpts.sourceUrls, [selfRedirect]);
  assert.deepEqual(
    selfOpts.extraUrls,
    [selfRedirect, "https://source.example.com/go/10"],
    "source_url 自身不算还原出的候选"
  );
  assert.deepEqual(noOriginOpts.sourceUrls, [""]);
  assert.deepEqual(noOriginOpts.extraUrls, [""], "无效 origin 时行为与只传 source_url 一致");
});

test("回填：正文仅含相对 /go/<id> 也进候选，还原后放进 extraUrls，输出无密钥", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-go-only-"));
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
  // 正文只有相对 /go/<id>，不含任何其它候选关键词；origin 只由 source_url 提供。
  const sourceUrl = "https://source.example.com/post/7";
  db.prepare("INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)").run(
    1,
    "只有相对 /go 的帖子",
    "点此下单 /go/123",
    sourceUrl
  );
  db.close();

  const optsPath = path.join(dir, "opts.jsonl");
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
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
  assert.match(result.stdout, /候选=1/, "仅含相对 /go/<id> 的正文必须进入候选");

  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(optsLines.length, 1, "dry-run 也应把候选传给 convertAffiliateLinks");
  assert.deepEqual(optsLines[0].sourceUrls, [sourceUrl], "sourceUrls 仍只含 source_url");
  assert.deepEqual(
    optsLines[0].extraUrls,
    [sourceUrl, "https://source.example.com/go/123"],
    "相对 /go/<id> 必须按 source_url 的 origin 还原进 extraUrls"
  );
  assert.doesNotMatch(result.stdout, /appSecret|appKey/, "输出不能泄漏密钥");

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("回填 APPLY：新增行 raw_url 归一化，不落 utm/spm/fragment", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-normalize-"));
  const dbPath = path.join(dir, "test.db");
  const rawUrl = "https://item.jd.com/333.html?utm_source=fresh&spm=abc#frag";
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
  db.prepare("INSERT INTO posts (id, title, content) VALUES (?, ?, ?)").run(
    1,
    "新增归一化行",
    rawUrl
  );
  db.close();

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
        MOCK_AFFILIATE_RESULTS: JSON.stringify([
          {
            rawUrl,
            status: "converted",
            targetUrl: "https://item.jd.com/promoted-333.html",
            label: "去京东购买",
            provider: "jd",
          },
        ]),
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const verify = new Database(dbPath, { readonly: true });
  const links = verify
    .prepare("SELECT raw_url, target_url, provider FROM post_links ORDER BY id")
    .all();
  verify.close();
  assert.equal(links.length, 1, "新链接应插入一行");
  assert.equal(links[0].raw_url, "https://item.jd.com/333.html");
  assert.doesNotMatch(links[0].raw_url, /utm_|spm=|#/, "新行不能带 utm/spm/fragment");
  assert.equal(links[0].target_url, "https://item.jd.com/promoted-333.html");
  assert.equal(links[0].provider, "jd");

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("回填候选：content 仅含 jingfen.m/item.m/pro.m 或 source_url 可转帖能进候选，tb3.cn 噪声不入选", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-candidates-"));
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
  const insert = db.prepare(
    "INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)"
  );
  insert.run(1, "jingfen-m-content", "https://jingfen.m.jd.com/detail/123456789.html", "");
  insert.run(2, "item-m-content", "https://item.m.jd.com/product/100012043978.html", "");
  insert.run(3, "pro-m-content", "https://pro.m.jd.com/mall/active/AbC_123/index.html", "");
  insert.run(
    4,
    "source-url-only",
    "正文没有任何候选关键词",
    "https://pro.jd.com/mall/active/AbC_123/index.html"
  );
  insert.run(5, "tb3cn-noise", "参考 tb3.cn/abcdef 不是京东短链", "");
  insert.run(6, "tb3cn-source-noise", "纯文字", "https://tb3.cn/abcdef");
  db.close();

  const optsPath = path.join(dir, "opts.jsonl");
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
    {
      cwd: root,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        MOCK_AFFILIATE_RESULTS: "[]",
        MOCK_AFFILIATE_OPTS_OUT: optsPath,
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /候选=4/, "仅 jingfen.m/item.m/pro.m 与 source_url 可转帖进入候选");
  for (const id of [1, 2, 3, 4]) {
    assert.match(result.stdout, new RegExp(`#${id} 无可转链接`), `#${id} 应在候选中`);
  }
  assert.doesNotMatch(result.stdout, /#5 /, "tb3.cn 子串噪声不得仅因 3.cn 子串进候选");
  assert.doesNotMatch(result.stdout, /#6 /, "source_url 的 tb3.cn 同样不得进候选");

  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(optsLines.length, 4, "每个候选帖调用一次 convertAffiliateLinks");
  const sourceOnly = optsLines.find((o) => o.postId === 4);
  assert.deepEqual(sourceOnly?.sourceUrls, ["https://pro.jd.com/mall/active/AbC_123/index.html"]);

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("回填候选：老库无 source_url 列时不拼 source_url 条件，脚本仍可运行", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-legacy-"));
  const dbPath = path.join(dir, "test.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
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
  db.prepare("INSERT INTO posts (id, title, content) VALUES (?, ?, ?)").run(
    1,
    "legacy-jingfen-m",
    "https://jingfen.m.jd.com/detail/123456789.html"
  );
  db.close();

  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
    {
      cwd: root,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        MOCK_AFFILIATE_RESULTS: "[]",
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /候选=1/);
  assert.match(result.stdout, /#1 无可转链接/);

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const createBackfillDb = (dbPath: string, ids: number[], rawUrl: string) => {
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
  const insertPost = db.prepare(
    "INSERT INTO posts (id, title, content, source_url) VALUES (?, ?, ?, ?)"
  );
  const insertLink = db.prepare(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, provider)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (const id of ids) {
    insertPost.run(id, `候选帖${id}`, rawUrl, "");
    insertLink.run(id, rawUrl, rawUrl, "直达链接", "");
  }
  db.close();
};

test("回填 --ids：只处理指定 id 的帖子并写库，其余帖子 post_links 不变", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-ids-"));
  const dbPath = path.join(dir, "test.db");
  const rawUrl = "https://item.jd.com/222.html";
  createBackfillDb(dbPath, [1, 2, 3], rawUrl);
  const optsPath = path.join(dir, "opts.jsonl");

  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--experimental-test-module-mocks",
      runner,
      "--ids",
      "2",
      "--apply",
      "--limit",
      "50",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        MOCK_AFFILIATE_RESULTS: JSON.stringify([
          {
            rawUrl,
            status: "converted",
            targetUrl: "https://item.jd.com/promoted-222.html",
            label: "去京东购买",
            provider: "jd",
          },
        ]),
        MOCK_AFFILIATE_OPTS_OUT: optsPath,
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /候选=1/, "只选中 --ids 指定的候选帖");
  assert.match(result.stdout, /定向ids=1/, "启动日志包含 ids 数量");
  assert.match(result.stdout, /#2 \[jd\]/, "应处理并转换 #2");
  assert.doesNotMatch(result.stdout, /#1\b/, "不得处理 #1");
  assert.doesNotMatch(result.stdout, /#3\b/, "不得处理 #3");

  const optsLines = fs
    .readFileSync(optsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(optsLines.length, 1);
  assert.equal(optsLines[0].postId, 2, "只对 #2 调用转链");

  type LinkRow = { post_id: number; target_url: string; provider: string };
  const verify = new Database(dbPath, { readonly: true });
  const links = verify
    .prepare("SELECT post_id, target_url, provider FROM post_links ORDER BY post_id")
    .all() as LinkRow[];
  verify.close();
  assert.equal(links.length, 3, "不回填时不应新增链接行");
  const byPost = new Map<number, LinkRow>(links.map((link) => [link.post_id, link]));
  assert.equal(byPost.get(1)?.target_url, rawUrl, "#1 的 post_links 不得被改写");
  assert.equal(byPost.get(1)?.provider, "");
  assert.equal(byPost.get(3)?.target_url, rawUrl, "#3 的 post_links 不得被改写");
  assert.equal(byPost.get(3)?.provider, "");
  assert.equal(byPost.get(2)?.target_url, "https://item.jd.com/promoted-222.html");
  assert.equal(byPost.get(2)?.provider, "jd");

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("回填 --ids：非法输入/空值/超量 exit 2，不发请求不写库", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-ids-bad-"));
  const dbPath = path.join(dir, "test.db");
  const rawUrl = "https://item.jd.com/222.html";
  createBackfillDb(dbPath, [1, 2, 3], rawUrl);
  const optsPath = path.join(dir, "opts.jsonl");
  const tooMany = Array.from({ length: 501 }, (_, i) => i + 1).join(",");

  const cases: string[][] = [
    ["--ids", "abc"],
    ["--ids", "1,abc"],
    ["--ids", "0"],
    ["--ids"],
    ["--ids", "--apply"],
    ["--ids", tooMany],
  ];
  for (const args of cases) {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--experimental-test-module-mocks",
        runner,
        "--apply",
        "--limit",
        "50",
        ...args,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: dbPath,
          MOCK_AFFILIATE_RESULTS: JSON.stringify([
            {
              rawUrl,
              status: "converted",
              targetUrl: "https://item.jd.com/promoted-222.html",
              label: "去京东购买",
              provider: "jd",
            },
          ]),
          MOCK_AFFILIATE_OPTS_OUT: optsPath,
        },
        encoding: "utf8",
      }
    );
    assert.equal(
      result.status,
      2,
      `${args.join(" ")} 必须 exit 2：${result.stderr || result.stdout}`
    );
    assert.match(result.stderr, /--ids/, `${args.join(" ")} 必须打印明确错误`);
  }

  assert.equal(fs.existsSync(optsPath), false, "非法 --ids 不得调用转链");
  const verify = new Database(dbPath, { readonly: true });
  const links = verify
    .prepare("SELECT post_id, target_url, provider FROM post_links ORDER BY post_id")
    .all();
  verify.close();
  assert.equal(links.length, 3);
  for (const link of links) {
    assert.equal(link.target_url, rawUrl, "非法 --ids 不得写库");
    assert.equal(link.provider, "");
  }

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("回填：unresolved/failed 打印脱敏归因，不泄漏密钥/完整 URL/sign/message", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-affiliate-backfill-diag-"));
  const dbPath = path.join(dir, "test.db");
  const rawUrl =
    "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&goods_sign=SECRET_SIGN_ABC";
  createBackfillDb(dbPath, [1], rawUrl);
  const secret = "pdd-client-secret-NEVER-LOG";

  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--experimental-test-module-mocks", runner, "--limit", "50"],
    {
      cwd: root,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PDD_UNION_CLIENT_SECRET: secret,
        MOCK_AFFILIATE_RESULTS: JSON.stringify([
          {
            rawUrl,
            status: "unresolved",
            reason: "detail_goods_id_list_deprecated",
            provider: "pdd",
            label: "去拼多多购买",
            message: `full ${rawUrl} secret ${secret}`,
          },
          {
            rawUrl,
            status: "failed",
            ErrorCode: "10002",
            errorCode: "40004",
            subCode: "bad sign SECRET_SIGN_ABC",
            provider: "pdd",
            label: "去拼多多购买",
            message: `sign=SECRET_SIGN_ABC secret=${secret}`,
          },
          {
            rawUrl,
            status: "failed",
            provider: "pdd",
            label: "去拼多多购买",
          },
        ]),
      },
      encoding: "utf8",
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /#1 \[pdd\] unresolved reason=detail_goods_id_list_deprecated/);
  assert.match(result.stdout, /#1 \[pdd\] failed reason=ErrorCode=10002,errorCode=40004/);
  assert.match(result.stdout, /#1 \[pdd\] failed reason=-/, "无归因字段时打印占位符");
  assert.match(result.stdout, /unresolved=1 failed=2/, "汇总口径不变");
  assert.doesNotMatch(
    result.stdout,
    /SECRET_SIGN_ABC|pdd-client-secret-NEVER-LOG|goods_id=123456789|message|subCode/
  );

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/* 2026-12-26：拼多多限流等槽（复用 jd-union.waitUnionSlot），纯离线桩，无任何真实外呼 */
const PDD_WAIT_CONFIG = {
  clientId: "pdd-client",
  clientSecret: "pdd-secret-NEVER-LOG",
  pid: "1234567_123456789",
  apiUrl: "https://gw-api.pinduoduo.com/api/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  timeoutMs: 500,
  qps: 2,
  cacheTtlMs: 1_000,
};
const PDD_WAIT_URL = "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_WAIT_OK";
const PDD_WAIT_TARGET = "https://p.pinduoduo.com/WaitOk";
const noCacheWait = async <T>(_key: string, _ttl: number, fn: () => Promise<T>): Promise<T> => fn();
const pddWaitTransport = () => async () => ({
  status: 200,
  text: JSON.stringify({
    goods_promotion_url_generate_response: {
      goods_promotion_url_list: [{ mobile_short_url: PDD_WAIT_TARGET }],
    },
  }),
});

test("拼多多：40ms 有界轮询等槽直到成功，只发一次网关请求", async () => {
  const { convertPddLinks } = await import("../src/lib/pdd-union.ts");
  let calls = 0;
  const transport = pddWaitTransport();
  const wrapped = async () => {
    calls += 1;
    return transport();
  };
  let gate = 0;
  const results = await convertPddLinks(PDD_WAIT_URL, {
    config: PDD_WAIT_CONFIG,
    transport: wrapped,
    cached: noCacheWait,
    rateLimit: () => {
      gate += 1;
      return gate <= 3
        ? { ok: false, remaining: 0, retryAfter: 1 }
        : { ok: true, remaining: 1, retryAfter: 0 };
    },
    onDiagnostic: () => {},
  });
  assert.equal(gate, 4, "连续被拒后继续 40ms 轮询 rateLimit，而非一次即放弃");
  assert.equal(results[0]?.status, "converted");
  assert.equal(results[0]?.targetUrl, PDD_WAIT_TARGET);
  assert.equal(calls, 1, "等待只轮询本机令牌桶，不增加网关请求");
});

test("拼多多：有界超时后零额外网关请求，等待受 min(1000ms, timeoutMs) 约束", async () => {
  const { convertPddLinks } = await import("../src/lib/pdd-union.ts");
  let calls = 0;
  const transport = pddWaitTransport();
  const wrapped = async () => {
    calls += 1;
    return transport();
  };
  const diagnostics: string[] = [];
  let gate = 0;
  const start = Date.now();
  const results = await convertPddLinks(PDD_WAIT_URL, {
    config: { ...PDD_WAIT_CONFIG, timeoutMs: 120 },
    transport: wrapped,
    cached: noCacheWait,
    rateLimit: () => {
      gate += 1;
      return { ok: false, remaining: 0, retryAfter: 1 };
    },
    onDiagnostic: (info) => diagnostics.push(info.reason),
  });
  const elapsed = Date.now() - start;
  assert.equal(results[0]?.status, "failed");
  assert.equal(calls, 0, "限流超时不得发网关请求");
  assert.deepEqual(diagnostics, ["rate_limited"]);
  assert.ok(gate >= 2 && gate <= 5, `轮询次数应有界（实际 ${gate}）`);
  assert.ok(elapsed < 400, `等待应有界（实际 ${elapsed}ms）`);
});

test("拼多多：注入时钟验证 pddunion 桶 40ms 轮询、上限 min(1000ms, timeoutMs) 与 qps<=0", async () => {
  const { waitUnionSlot } = await import("../src/lib/jd-union.ts");
  let clock = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
  };
  const buckets: string[] = [];
  const timedOut = await waitUnionSlot(
    (bucket) => {
      buckets.push(bucket);
      return { ok: false, remaining: 0, retryAfter: 1 };
    },
    "pddunion",
    { qps: 2, timeoutMs: 100 },
    sleep,
    () => clock
  );
  assert.equal(timedOut, false);
  assert.ok(buckets.length >= 2, "连续被拒后轮询 rateLimit");
  assert.ok(
    buckets.every((bucket) => bucket === "pddunion"),
    "必须走 pddunion 限流桶"
  );
  assert.ok(clock <= 100, `等待总时长不超过 min(1000ms, timeoutMs)（实际 ${clock}ms）`);
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms === 40), "固定 40ms 轮询");

  let zeroCalls = 0;
  const qpsZero = await waitUnionSlot(
    () => {
      zeroCalls += 1;
      return { ok: true, remaining: 1, retryAfter: 0 };
    },
    "pddunion",
    { qps: 0, timeoutMs: 500 },
    sleep,
    () => clock
  );
  assert.equal(qpsZero, false);
  assert.equal(zeroCalls, 0, "qps<=0 直接失败，不调用 rateLimit");
});

/**
 * convertAndStoreAffiliateLinks 的共享预算探针：子进程 mock.module 只包一层 spy，
 * 记录传入 convertAffiliateLinks 的 opts.budgetMs 后仍调用真实实现，
 * 注入慢 resolver/transport 验证到点后停止发起新网络调用。
 */
const BUDGET_PROBE = `
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const root = process.cwd();
register(pathToFileURL(path.join(root, "tests/support/loader.mjs")).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbj-store-budget-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.AUTOLINK_ENABLED;
delete process.env.AUTOLINK_PDD_ENABLED;

const affiliateUrl = pathToFileURL(path.join(root, "src/lib/affiliate.ts")).href;
const real = await import(affiliateUrl);
const seen = [];
mock.module(affiliateUrl, {
  namedExports: {
    ...real,
    convertAffiliateLinks: async (content, opts) => {
      seen.push({ budgetMs: opts?.budgetMs, at: Date.now() });
      return real.convertAffiliateLinks(content, opts);
    },
  },
});
const db = await import(pathToFileURL(path.join(root, "src/lib/db.ts")).href);
const store = await import(pathToFileURL(path.join(root, "src/lib/affiliate-store.ts")).href);

const PDD_CONFIG = {
  clientId: "pdd-client",
  clientSecret: "pdd-secret-NEVER-LOG",
  pid: "1234567_123456789",
  apiUrl: "https://gw-api.pinduoduo.com/api/router",
  methodDetail: "pdd.ddk.goods.detail",
  methodPromotion: "pdd.ddk.goods.promotion.url.generate",
  timeoutMs: 2000,
  qps: 50,
  cacheTtlMs: 1,
};
const content =
  Array.from({ length: 8 }, (_, i) =>
    "https://mobile.yangkeduo.com/goods.html?goods_sign=SIGN_BUDGET_" + i
  ).join("\\n") + "\\nhttps://t.cn/BUDGET8";

const calls = { transport: [], resolve: [] };
const wait = (signal, ms) =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          done();
        },
        { once: true }
      );
    }
  });
const slowTransport = async (req) => {
  calls.transport.push(Date.now());
  await wait(req.signal, 120);
  return { status: 0, text: "" };
};
const slowResolve = async (_url, signal) => {
  calls.resolve.push(Date.now());
  await wait(signal, 60);
  return null;
};
const deps = {
  pdd: { config: PDD_CONFIG, transport: slowTransport },
  resolveShortLink: slowResolve,
};

try {
  await store.convertAndStoreAffiliateLinks({ postId: 1, content, ...deps });
  assert.equal(
    seen[0]?.budgetMs,
    store.INGEST_AFFILIATE_BUDGET_MS,
    "不传 budgetMs 时必须把 5000ms 共享预算传给 convertAffiliateLinks"
  );
  assert.equal(seen[0]?.budgetMs, 5000);
  assert.ok(
    calls.transport.length > 0 && calls.resolve.length > 0,
    "慢 resolver/transport 必须真实被调用"
  );

  calls.transport.length = 0;
  calls.resolve.length = 0;
  const start = Date.now();
  await store.convertAndStoreAffiliateLinks({ postId: 2, content, ...deps, budgetMs: 200 });
  const elapsed = Date.now() - start;
  assert.equal(seen[1]?.budgetMs, 200, "显式 budgetMs 必须优先生效");
  assert.ok(
    calls.transport.length >= 1 && calls.transport.length <= 3,
    "200ms 预算下慢 transport 调用次数应有界（实际 " + calls.transport.length + "）"
  );
  assert.ok(
    calls.transport.every((t) => t <= start + 240),
    "首个转链阶段在 200ms 预算后不得发起新的 transport 调用"
  );
  assert.ok(
    calls.resolve.every((t) => t <= start + 240),
    "首个转链阶段在 200ms 预算后不得发起新的 resolver 调用"
  );
  assert.ok(elapsed < 1000, "200ms 预算截断后应在 1s 内结束（实际 " + elapsed + "ms）");
  console.log("BUDGET_PROBE_OK " + JSON.stringify({ seen, calls, elapsed }));
} finally {
  await db.closeStore();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
`;

test("共享预算：默认把 INGEST_AFFILIATE_BUDGET_MS 传给 convertAffiliateLinks，显式 budgetMs 优先生效并按 200ms 截断", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-test-module-mocks", "--input-type=module", "-e", BUDGET_PROBE],
    { cwd: root, encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /BUDGET_PROBE_OK/);
});
