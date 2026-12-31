#!/usr/bin/env node
/**
 * 存量「官方热榜」帖文案回填：把已发布帖改成新口径。
 *
 *   node scripts/official-rank-copy-backfill.mjs                 # 默认 dry-run（零写库，readonly 打开）
 *   node scripts/official-rank-copy-backfill.mjs --apply         # 事务内写库
 *   node scripts/official-rank-copy-backfill.mjs --self-test     # :memory: 自建样本自测，不碰真实库
 *   DB_PATH=data/zhxb.db node scripts/official-rank-copy-backfill.mjs
 *
 * 匹配判据（三重，与 Reader 核对一致）：
 *   JOIN channels c ON c.id = p.channel_id
 *   WHERE c.slug = 'official-rank' AND p.source_name = '线报局 · 官方热榜' AND p.fingerprint LIKE 'official-rank|%'
 *
 * 变换规则：
 *   title（按顺序）：京东高佣榜→京东热销榜；淘宝高佣精选→淘宝热销精选；
 *                    拼多多热销高佣榜→拼多多热销榜；兜底 高佣→热销。
 *   content（按行 split('\n')）：删「佣金：」开头行；删「含推广链接：」开头行；
 *                    其余行（含榜单名行）做同样的名字替换。
 *   直达链接：取 post_links 里 provider<>'' AND label LIKE '%直达链接' 的第一条 target_url；
 *                    正文已有「直达链接」行则跳过，否则末尾追加「直达链接：<target_url>」；
 *                    无可用 target_url 则不追加并计 skipped_no_link。
 *   channels：UPDATE channels SET description='淘宝/京东/拼多多联盟官方热销榜精选，自动更新。'
 *                    WHERE slug='official-rank' AND description <> 新值。
 *
 * 退出码：0 成功（含 matched=0 的 --apply）；1 DB 不存在 / 自测失败；2 未知参数。
 * 依赖：仅 node 内置 + better-sqlite3（容器 /app 无完整 node_modules，勿引入其他包）。
 */
import path from "node:path";
import Database from "better-sqlite3";
import { FTS_SCHEMA_SQL, registerFtsFunctions } from "../src/lib/fts.ts";
import { SqlJsCompat } from "../src/lib/sqlite-driver.ts";

process.umask(0o077);

const NEW_DESCRIPTION = "淘宝/京东/拼多多联盟官方热销榜精选，自动更新。";
const SOURCE_NAME = "线报局 · 官方热榜";
const NAME_REPLACEMENTS = [
  ["京东高佣榜", "京东热销榜"],
  ["淘宝高佣精选", "淘宝热销精选"],
  ["拼多多热销高佣榜", "拼多多热销榜"],
];

/** 榜单名/标题统一替换：三条精确映射按顺序，最后兜底 高佣→热销 */
function transformName(text) {
  let out = String(text ?? "");
  for (const [from, to] of NAME_REPLACEMENTS) out = out.split(from).join(to);
  return out.replace(/高佣/g, "热销");
}

/** 单帖 content 变换：返回 { text, removedLines, nameReplaced, hasDirectLinkLine } */
function transformContent(content) {
  const lines = String(content ?? "").split("\n");
  const kept = [];
  let removedLines = 0;
  let nameReplaced = false;
  let hasDirectLinkLine = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("佣金：")) {
      removedLines++;
      continue;
    }
    if (line.startsWith("含推广链接：")) {
      removedLines++;
      continue;
    }
    const mapped = transformName(line);
    if (mapped !== line) nameReplaced = true;
    if (mapped.startsWith("直达链接")) hasDirectLinkLine = true;
    kept.push(mapped);
  }
  return { text: kept.join("\n"), removedLines, nameReplaced, hasDirectLinkLine };
}

const SELECT_POSTS = `
  SELECT p.id, p.title, p.content
  FROM posts p
  JOIN channels c ON c.id = p.channel_id
  WHERE c.slug = 'official-rank'
    AND p.source_name = ?
    AND p.fingerprint LIKE 'official-rank|%'
  ORDER BY p.id ASC`;
const SELECT_LINK = `
  SELECT target_url FROM post_links
  WHERE post_id = ? AND provider <> '' AND label LIKE '%直达链接'
  ORDER BY id LIMIT 1`;

/**
 * 计算每帖将发生的变更（纯函数，dry-run/apply 共用）。
 * 返回 { id, oldTitle, newTitle, titleChanged, removedLines, lineDelta,
 *        willAppendLink, linkSkippedNoLink, linkAlreadyInContent, oldLines, newLines }
 */
function computeChange(row, targetUrl) {
  const t = transformContent(row.content);
  const newTitle = transformName(row.title);
  let willAppendLink = false;
  let linkSkippedNoLink = false;
  if (!t.hasDirectLinkLine) {
    if (targetUrl) willAppendLink = true;
    else linkSkippedNoLink = true;
  }
  const finalLines = willAppendLink
    ? [...t.text.split("\n"), `直达链接：${targetUrl}`]
    : t.text.split("\n");
  return {
    id: row.id,
    oldTitle: row.title,
    newTitle,
    titleChanged: newTitle !== row.title,
    removedLines: t.removedLines,
    lineDelta: finalLines.length - String(row.content ?? "").split("\n").length,
    willAppendLink,
    linkSkippedNoLink,
    linkAlreadyInContent: t.hasDirectLinkLine,
    oldLines: String(row.content ?? "").split("\n").length,
    newLines: finalLines.length,
  };
}

function shortTitle(title) {
  const s = String(title ?? "");
  return s.length > 30 ? `${s.slice(0, 30)}…` : s;
}

function printUsage() {
  console.log(`用法：
  node scripts/official-rank-copy-backfill.mjs                # 默认 dry-run（零写库，readonly）
  node scripts/official-rank-copy-backfill.mjs --apply        # 事务内写库（title/content/channels.description）
  node scripts/official-rank-copy-backfill.mjs --self-test    # :memory: 自测，不碰真实库

参数：
  --apply       真正写库；缺省为 dry-run，只输出将变更的 id / title 前 30 字 / content 行数变化
  --self-test   在 :memory: 数据库自建 2 条样本帖（一条旧文案带链、一条无链），验证三种变换 + dry-run 零写库
  --help        显示本帮助

环境：
  DB_PATH       SQLite 路径，缺省 data/zhxb.db（相对当前工作目录）

退出码：0 成功（含 matched=0）；1 DB 不存在 / 自测失败；2 未知参数。
输出：逐条 [id] 变更摘要 + 末行单行 JSON 摘要 {mode, matched, changed, skipped_no_link, description_updated}。`);
}

/** 对一个已打开的 db 跑完整流程；dry-run 不写任何行 */
function runOnDb(db, apply) {
  const rows = db.prepare(SELECT_POSTS).all(SOURCE_NAME);
  const descRow = db
    .prepare("SELECT COUNT(*) AS n FROM channels WHERE slug='official-rank' AND description <> ?")
    .get(NEW_DESCRIPTION).n;
  const changes = rows.map((row) => {
    const link = db.prepare(SELECT_LINK).get(row.id);
    return computeChange(row, link ? link.target_url : "");
  });
  const changed = changes.filter(
    (c) => c.titleChanged || c.removedLines > 0 || c.willAppendLink
  ).length;
  const skippedNoLink = changes.filter((c) => c.linkSkippedNoLink).length;

  for (const c of changes) {
    const linkNote = c.linkSkippedNoLink
      ? "补链: 无可用链接(skipped_no_link)"
      : c.linkAlreadyInContent
        ? "补链: 正文已有直达链接行"
        : c.willAppendLink
          ? "补链: 是"
          : "补链: 否";
    console.log(
      `[${c.id}] title: ${shortTitle(c.oldTitle)}${c.titleChanged ? ` -> ${shortTitle(c.newTitle)} (变)` : " (不变)"}; ` +
        `content 行数 ${c.oldLines} -> ${c.newLines} (删 ${c.removedLines} 行); ${linkNote}`
    );
  }

  if (apply && rows.length > 0) {
    const tx = db.transaction(() => {
      const updPost = db.prepare("UPDATE posts SET title = ?, content = ? WHERE id = ?");
      const updDesc = db.prepare(
        "UPDATE channels SET description = ? WHERE slug='official-rank' AND description <> ?"
      );
      for (const c of changes) {
        if (!(c.titleChanged || c.removedLines > 0 || c.willAppendLink)) continue;
        const row = rows.find((r) => r.id === c.id);
        const t = transformContent(row.content);
        let finalContent = t.text;
        if (c.willAppendLink) {
          const link = db.prepare(SELECT_LINK).get(c.id);
          finalContent = `${t.text}\n直达链接：${link.target_url}`;
        }
        updPost.run(c.newTitle, finalContent, c.id);
      }
      if (descRow > 0) updDesc.run(NEW_DESCRIPTION, NEW_DESCRIPTION);
    });
    tx();
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    matched: rows.length,
    changed,
    skipped_no_link: skippedNoLink,
    description_updated: descRow,
  };
  console.log(JSON.stringify(summary));
  return summary;
}

/** 自测：:memory: 造样本帖（基础 2 条 + 兜底/回滚补测 3 条），验证变换 + dry-run 零写库 + apply/回滚 */
function selfTest() {
  const failures = [];
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` :: ${detail}` : ""}`);
    if (!ok) failures.push(name);
  };

  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', source_name TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE post_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, raw_url TEXT NOT NULL DEFAULT '',
      target_url TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare(
    "INSERT INTO channels (slug, name, description) VALUES ('official-rank', '官方热榜', '淘宝/京东/拼多多联盟官方高佣榜精选，自动更新。')"
  ).run();
  // 帖 1：旧文案带链（含 佣金：/含推广链接： 行、榜单名行）
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run(
    "京东高佣榜 Top1 电动牙刷",
    [
      "京东高佣榜为每日更新",
      "商品A 券后 29.9元",
      "佣金：佣金比例 20%｜预计佣金 10元",
      "含推广链接：通过本站链接下单，本站可能获得联盟佣金；价格与优惠以商品页为准。",
    ].join("\n"),
    SOURCE_NAME,
    "official-rank|1"
  );
  db.prepare(
    "INSERT INTO post_links (post_id, raw_url, target_url, label, provider) VALUES (1, 'https://u.jd.com/raw', 'https://u.jd.com/target', '直达链接', 'jd')"
  ).run();
  // 帖 2：无链 + 兜底替换（标题、正文各含一次「高佣」）
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run(
    "淘宝高佣精选 今日 第一名",
    "淘宝高佣精选商品B\n拼多多热销高佣榜商品C",
    SOURCE_NAME,
    "official-rank|2"
  );

  const row1Before = db.prepare("SELECT title, content FROM posts WHERE id=1").get();
  const row2Before = db.prepare("SELECT title, content FROM posts WHERE id=2").get();

  // dry-run：零写库
  const dry = runOnDb(db, false);
  check("dry-run matched=2", dry.matched === 2, JSON.stringify(dry));
  check("dry-run changed=2", dry.changed === 2);
  check("dry-run skipped_no_link=1", dry.skipped_no_link === 1);
  check(
    "dry-run 零写库 post1",
    JSON.stringify(db.prepare("SELECT title, content FROM posts WHERE id=1").get()) ===
      JSON.stringify(row1Before)
  );
  check(
    "dry-run 零写库 post2",
    JSON.stringify(db.prepare("SELECT title, content FROM posts WHERE id=2").get()) ===
      JSON.stringify(row2Before)
  );
  check(
    "dry-run 零写库 channels",
    db.prepare("SELECT description FROM channels WHERE slug='official-rank'").get().description ===
      "淘宝/京东/拼多多联盟官方高佣榜精选，自动更新。"
  );

  // apply：事务内写
  const applied = runOnDb(db, true);
  check("apply matched=2 changed=2", applied.matched === 2 && applied.changed === 2);
  check("apply description_updated=1", applied.description_updated === 1);

  const row1After = db.prepare("SELECT title, content FROM posts WHERE id=1").get();
  const row2After = db.prepare("SELECT title, content FROM posts WHERE id=2").get();
  check("title 变换（精确映射）", row1After.title === "京东热销榜 Top1 电动牙刷", row1After.title);
  check(
    "title 变换（淘宝 + 兜底）",
    row2After.title === "淘宝热销精选 今日 第一名",
    row2After.title
  );
  const c1 = row1After.content.split("\n");
  check(
    "content 删 佣金：/含推广链接： 行",
    !c1.some((l) => l.startsWith("佣金：") || l.startsWith("含推广链接：")),
    row1After.content
  );
  check("content 榜单名行替换", c1[0] === "京东热销榜为每日更新", c1[0]);
  check("content 保留普通行", c1[1] === "商品A 券后 29.9元", c1[1]);
  check(
    "content 末尾补直达链接",
    c1[c1.length - 1] === "直达链接：https://u.jd.com/target",
    c1[c1.length - 1]
  );
  check(
    "content 无链帖只换名不补链",
    row2After.content === "淘宝热销精选商品B\n拼多多热销榜商品C",
    row2After.content
  );
  check(
    "channels.description 已更新",
    db.prepare("SELECT description FROM channels WHERE slug='official-rank'").get().description ===
      NEW_DESCRIPTION
  );

  // 幂等：再跑一次 apply 应无任何写变更（changed/description_updated=0）；
  // skipped_no_link 是逐轮状态报告（帖 2 本就无链），不随幂等归零。
  const again = runOnDb(db, true);
  check(
    "幂等：二次 apply changed=0 / description_updated=0",
    again.changed === 0 && again.description_updated === 0,
    JSON.stringify(again)
  );

  // ---- 追加用例（Validator 变异补测，2026-12-31）----

  // A. 裸「高佣」兜底替换：title/content 均不在三条精确映射内，只走兜底 高佣→热销
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run("积分高佣兑换 今日精选", "积分高佣兑换规则：每日更新", SOURCE_NAME, "official-rank|3");
  const bare = runOnDb(db, true);
  check(
    "兜底替换：title 裸「高佣」→ 热销",
    db.prepare("SELECT title FROM posts WHERE id=3").get().title === "积分热销兑换 今日精选",
    db.prepare("SELECT title FROM posts WHERE id=3").get().title
  );
  check(
    "兜底替换：content 裸「高佣」→ 热销",
    db.prepare("SELECT content FROM posts WHERE id=3").get().content ===
      "积分热销兑换规则：每日更新",
    db.prepare("SELECT content FROM posts WHERE id=3").get().content
  );
  check(
    "兜底替换：apply matched=3 changed=1（仅新帖变更）",
    bare.matched === 3 && bare.changed === 1,
    JSON.stringify(bare)
  );

  // B. 事务回滚：注入第二笔 UPDATE 抛错，断言同事务内已执行的首笔写入被回滚。
  // 先把 channels.description 复位为旧值，使本事务里 description 也在「将写入」集合中。
  const OLD_DESCRIPTION = "淘宝/京东/拼多多联盟官方高佣榜精选，自动更新。";
  db.prepare("UPDATE channels SET description = ? WHERE slug='official-rank'").run(OLD_DESCRIPTION);
  // 帖 4：正常旧文案带链（事务内第一笔真正 UPDATE）；帖 5：正常旧文案（第二笔 UPDATE，注入抛错）
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run(
    "京东高佣榜 回滚样本A",
    ["回滚样本A", "佣金：佣金比例 10%"].join("\n"),
    SOURCE_NAME,
    "official-rank|4"
  );
  db.prepare(
    "INSERT INTO post_links (post_id, raw_url, target_url, label, provider) VALUES (4, 'https://u.jd.com/r4', 'https://u.jd.com/r4t', '直达链接', 'jd')"
  ).run();
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run("淘宝高佣精选 回滚样本B", "淘宝高佣精选商品D", SOURCE_NAME, "official-rank|5");

  const post4Before = JSON.stringify(
    db.prepare("SELECT title, content FROM posts WHERE id=4").get()
  );
  const post5Before = JSON.stringify(
    db.prepare("SELECT title, content FROM posts WHERE id=5").get()
  );
  const descBefore = db
    .prepare("SELECT description FROM channels WHERE slug='official-rank'")
    .get().description;

  const origPrepare = db.prepare.bind(db);
  const origTransaction = db.transaction.bind(db);
  let txUsed = false;
  db.transaction = (...args) => {
    txUsed = true;
    return origTransaction(...args);
  };
  const WRAPPED = Symbol("xbj-backfill-wrapped");
  db.prepare = (sql, ...args) => {
    const stmt = origPrepare(sql, ...args);
    if (sql.startsWith("UPDATE posts") && !stmt[WRAPPED]) {
      stmt[WRAPPED] = true;
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...a) => {
        // UPDATE posts SET title=?, content=? WHERE id=? -> 参数 [newTitle, newContent, id]
        if (a[2] === 5) throw new Error("injected rollback");
        return origRun(...a);
      };
    }
    return stmt;
  };
  let threw = false;
  try {
    runOnDb(db, true);
  } catch {
    threw = true;
  }
  db.prepare = origPrepare;
  db.transaction = origTransaction;

  check(
    "事务包裹：apply 经 db.transaction 执行且抛错冒泡",
    txUsed && threw,
    `txUsed=${txUsed} threw=${threw}`
  );
  check(
    "回滚：事务内首笔写入（post4）被回滚",
    JSON.stringify(db.prepare("SELECT title, content FROM posts WHERE id=4").get()) === post4Before,
    db.prepare("SELECT title FROM posts WHERE id=4").get().title
  );
  check(
    "回滚：注入抛错的 post5 未落库",
    JSON.stringify(db.prepare("SELECT title, content FROM posts WHERE id=5").get()) === post5Before,
    db.prepare("SELECT title FROM posts WHERE id=5").get().title
  );
  check(
    "回滚：channels.description 未写入",
    db.prepare("SELECT description FROM channels WHERE slug='official-rank'").get().description ===
      descBefore
  );

  // 回滚后恢复：解除注入后再次 apply，post4/post5/description 正常写入
  runOnDb(db, true);
  check(
    "回滚后恢复：再次 apply 正常写入",
    db.prepare("SELECT title FROM posts WHERE id=4").get().title === "京东热销榜 回滚样本A" &&
      db.prepare("SELECT title FROM posts WHERE id=5").get().title === "淘宝热销精选 回滚样本B" &&
      db.prepare("SELECT description FROM channels WHERE slug='official-rank'").get()
        .description === NEW_DESCRIPTION
  );

  // C. 真实 FTS 触发器（2026-12-31 生产 --apply 实测复现 BUG经验录 21.2 的坑）：
  //    posts_fts_au 调用 cjk_tokens()，未注册时 apply 必须抛错并回滚；注册后成功且索引同步。
  db.prepare("ALTER TABLE posts ADD COLUMN platform TEXT NOT NULL DEFAULT ''").run();
  db.prepare(
    "INSERT INTO posts (channel_id, title, content, source_name, fingerprint) VALUES (1, ?, ?, ?, ?)"
  ).run("京东高佣榜 FTS样本", "FTS样本正文", SOURCE_NAME, "official-rank|6");
  const post6Before = db.prepare("SELECT title FROM posts WHERE id=6").get().title;
  db.exec(FTS_SCHEMA_SQL);
  let ftsThrew = false;
  try {
    runOnDb(db, true);
  } catch (err) {
    ftsThrew = String(err.message).includes("no such function: cjk_tokens");
  }
  check("FTS 触发器：未注册 cjk_tokens 时 apply 抛 no such function", ftsThrew);
  check(
    "FTS 触发器：抛错后事务回滚（post6 未写）",
    db.prepare("SELECT title FROM posts WHERE id=6").get().title === post6Before
  );
  registerFtsFunctions(new SqlJsCompat(db));
  const ftsApplied = runOnDb(db, true);
  check(
    "FTS 触发器：注册后 apply 成功（post6 变更）",
    ftsApplied.changed === 1 &&
      db.prepare("SELECT title FROM posts WHERE id=6").get().title === "京东热销榜 FTS样本"
  );
  const ftsRow = db.prepare("SELECT title FROM posts_fts WHERE docid=6").get();
  check(
    "FTS 触发器：posts_fts 索引同步为 cjk 单字 token",
    !!ftsRow && ftsRow.title !== "京东热销榜 FTS样本" && ftsRow.title.includes(" 热 ")
  );

  console.log(failures.length === 0 ? "SELF-TEST OK" : `SELF-TEST FAILED: ${failures.join("; ")}`);
  db.close();
  return failures.length === 0 ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const help = argv.includes("--help");
  const selfTestFlag = argv.includes("--self-test");
  const known = new Set(["--apply", "--help", "--self-test"]);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    console.error(
      `[official-rank-copy-backfill] 未知参数：${unknown.join(" ")}（用 --help 查看用法）`
    );
    process.exit(2);
  }
  if (help) {
    printUsage();
    process.exit(0);
  }
  if (selfTestFlag) process.exit(selfTest());

  const file = path.resolve(process.cwd(), process.env.DB_PATH ?? path.join("data", "zhxb.db"));
  // 自测之外不支持 :memory:（apply 需要真实文件）；dry-run 用 readonly 打开保证零写库
  let db;
  try {
    db = new Database(file, { readonly: !apply, fileMustExist: true });
  } catch (err) {
    console.error(`[official-rank-copy-backfill] 无法打开数据库：${file} :: ${err.message}`);
    process.exit(1);
  }
  db.pragma("busy_timeout = 10000");
  if (apply) {
    // 真实库的 posts_fts_au 触发器调用 cjk_tokens()（BUG经验录 21.2）：
    // 不注册会在 --apply 时抛 SqliteError: no such function: cjk_tokens 并回滚整个批次。
    registerFtsFunctions(new SqlJsCompat(db));
  }
  try {
    runOnDb(db, apply);
  } finally {
    db.close();
  }
}

main();
