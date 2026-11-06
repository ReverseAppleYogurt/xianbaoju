#!/usr/bin/env node
/**
 * 聚合栏目的「作者覆盖」探测：调 src/lib/defaults.ts 里的 limit / maxPerAuthor 之前先跑这个。
 *
 *   node scripts/author-coverage.mjs --source 12          # 用库里该源的 url + 选择器（推荐）
 *   node scripts/author-coverage.mjs --url https://news.ixbk.net/category-weibo/ --cap 2 --limit 100
 *   node scripts/author-coverage.mjs --source 12 --cap 0  # cap 0 = 不限制作者
 *
 * 背景：线报酷这类栏目一页挂 100 条、混着二三十个博主，只取前 16 条时第 17 位以后的博主永远采不到，
 * 表现为「频道建好了但一直是空的」。这里直接告诉你「当前 limit/cap 能覆盖哪些作者、哪些频道还空着」。
 */
import fs from "node:fs";
import path from "node:path";
import initSqlJs from "sql.js";
import * as cheerio from "cheerio";

const root = process.cwd();
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const sourceId = Number(flag("source", "0"));
const capOverride = flag("cap", null);
const limitOverride = flag("limit", null);

const DEFAULT_CONFIG = {
  item: "ul.new-post > li.article-list",
  title: "p.title a",
  titleAttr: "title",
  authorAttr: "data-louzhu",
  category: "span.badge-cat",
  skipDead: true,
  excludeCategories: "线报酷-公告",
  minTitleLength: 0,
  limit: 100,
  maxPerAuthor: 2,
};

/** 读库：源配置 + 频道名（用于把作者对上频道、看哪个频道还是空的） */
async function loadDb() {
  const dbPath = path.resolve(root, process.env.DB_PATH || "data/zhxb.db");
  if (!fs.existsSync(dbPath)) return null;
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(root, "node_modules", "sql.js", "dist", file),
  });
  const db = new SQL.Database(fs.readFileSync(dbPath));
  const rows = (sql, params = []) => {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const out = [];
    while (stmt.step()) out.push(stmt.getAsObject());
    stmt.free();
    return out;
  };
  const channels = rows(
    `SELECT c.slug, c.name,
       (SELECT COUNT(*) FROM posts p WHERE p.channel_id = c.id AND p.status = 'published') AS posts
     FROM channels c`
  ).map((c) => ({ ...c, posts: Number(c.posts) }));
  let source = null;
  if (sourceId) {
    source = rows(`SELECT id, name, url, config FROM sources WHERE id = ?`, [sourceId])[0] || null;
  }
  db.close();
  return { channels, source };
}

const db = await loadDb();
let config = { ...DEFAULT_CONFIG };
let url = flag("url", "");
if (db?.source) {
  try {
    config = { ...config, ...JSON.parse(db.source.config || "{}") };
  } catch {
    /* 配置不是 JSON 就用默认 */
  }
  url = db.source.url;
  console.log(`源 #${db.source.id} ${db.source.name}  ${url}`);
}
if (!url) url = "https://news.ixbk.net/category-weibo/";
if (limitOverride) config.limit = Number(limitOverride);
if (capOverride !== null) config.maxPerAuthor = Number(capOverride);

const res = await fetch(url, {
  headers: {
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  },
});
if (!res.ok) {
  console.error(`HTTP ${res.status}  ${url}`);
  process.exit(1);
}
const $ = cheerio.load(await res.text());
const exclude = String(config.excludeCategories || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const all = [];
$(config.item).each((_, el) => {
  const node = $(el);
  const cls = node.attr("class") || "";
  if (config.skipDead && /(^|[\s-])[\w-]*dead(\s|$)/.test(cls)) return;
  const titleNode = node.find(config.title).first();
  const title = (config.titleAttr ? titleNode.attr(config.titleAttr) : titleNode.text()) || "";
  const href = titleNode.attr("href") || "";
  const author = (titleNode.attr(config.authorAttr) || "").trim();
  const category = config.category ? node.find(config.category).first().text().trim() : "";
  if (!title.trim() || !href) return;
  if (exclude.includes(category)) return;
  if (title.trim().length < Number(config.minTitleLength || 0)) return;
  all.push({ title: title.trim(), author, category });
});

const perAuthor = new Map();
for (const item of all) {
  const key = item.author || "(未知作者)";
  perAuthor.set(key, (perAuthor.get(key) || 0) + 1);
}

const cap = Number(config.maxPerAuthor || 0);
const limit = Number(config.limit || all.length);
const picked = [];
const quota = new Map();
for (const item of all) {
  if (picked.length >= limit) break;
  if (cap > 0 && item.author) {
    if ((quota.get(item.author) || 0) >= cap) continue;
    quota.set(item.author, (quota.get(item.author) || 0) + 1);
  }
  picked.push(item);
}

const pad = (v, w) => String(v).padEnd(w);
console.log(`\n全页合格条目 ${all.length} 条 / 作者 ${perAuthor.size} 位`);
console.log(
  `当前配置 limit=${limit} maxPerAuthor=${cap || "不限"} → 取 ${picked.length} 条，覆盖作者 ${new Set(picked.map((i) => i.author)).size} 位\n`
);

const ordered = [...perAuthor.entries()].sort((a, b) => b[1] - a[1]);
const pickedAuthors = new Set(picked.map((i) => i.author));
for (const [author, count] of ordered) {
  const hit = pickedAuthors.has(author) ? "+" : "-";
  const channel = db?.channels.find(
    (c) => c.name === author || author.startsWith(c.name) || c.name.startsWith(author)
  );
  const mark = channel ? `${channel.slug}(${channel.posts} 条)` : "";
  console.log(`  ${hit} ${pad(author || "(未知作者)", 24)}${pad(count, 4)}${mark}`);
}

if (db) {
  const emptyNow = db.channels.filter((c) => c.posts === 0);
  const covered = emptyNow.filter((c) =>
    picked.some((i) => i.author === c.name || i.author.startsWith(c.name))
  );
  console.log(
    `\n库里空频道 ${emptyNow.length} 个，本次能覆盖 ${covered.length} 个：${covered.map((c) => c.name).join("、") || "无"}`
  );
}
console.log("");
