#!/usr/bin/env node
/**
 * 线报局 · 免登录抓取器（零依赖，Node 18+）
 *
 * 用法：
 *   node tools/fetch.mjs                          # 默认抓线报酷 10 条
 *   node tools/fetch.mjs --source=ixbk --limit=15 --detail
 *   node tools/fetch.mjs --source=sspai --limit=5
 *   node tools/fetch.mjs --source=weibo           # 微博热搜（可能 403）
 *   node tools/fetch.mjs --source=douban          # 豆瓣小组（多数需登录）
 *   node tools/fetch.mjs --push=http://localhost:3000/api/import --token=xxx
 *
 * 输出：终端表格 + JSON 文件（scraped/）
 */

import fs from "node:fs";
import path from "node:path";

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const arg = (name, fallback = "") => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf("=");
  return eq === -1 ? "true" : hit.slice(eq + 1);
};
const has = (name) => argv.includes(`--${name}`) || argv.some((a) => a.startsWith(`--${name}=`));

const OPT = {
  source: arg("source", "ixbk"),
  limit: Math.min(Number(arg("limit", "10")) || 10, 50),
  detail: has("detail"),
  json: has("json"),
  push: arg("push"),
  token: arg("token", process.env.WORKER_TOKEN || ""),
  save: arg("save"),
  delay: Number(arg("delay", "200")),
  keyword: arg("keyword", "线报"),
  mode: arg("mode", "search"),
};

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
};

const span = (n) =>
  [...String(n)].reduce(
    (w, ch) =>
      w +
      (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(
        ch
      )
        ? 2
        : 1),
    0
  );
const pad = (s, n) => {
  const str = String(s);
  return str + " ".repeat(Math.max(0, n - span(str)));
};
const clip = (s, n) => (span(s) <= n ? s : [...s].slice(0, Math.max(1, n - 1)).join("") + "…");

const decode = (s) =>
  String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");

const stripTags = (html) =>
  decode(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, { retry = 2, timeout = 15000, headers = {} } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retry; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Accept:
            "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9",
          ...headers,
        },
        signal: AbortSignal.timeout(timeout),
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retry) await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

function parseIxbkList(html) {
  const out = [];
  const itemRe = /<li class="article-list[^"]*">([\s\S]*?)<\/li>/g;
  let m;
  while ((m = itemRe.exec(html))) {
    const block = m[1];
    const cat = block.match(/<span class="badge-cat">([\s\S]*?)<\/span>/);
    const time = block.match(/<time[^>]*title="([^"]*)"/);
    const a = block.match(/<a\s+href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const attrs = a[2] || "";
    const titleAttr = attrs.match(/title="([^"]*)"/);
    const title = decode((titleAttr ? titleAttr[1] : stripTags(a[3])) || "").trim();
    if (!title) continue;
    out.push({
      title,
      url: new URL(decode(a[1]), "https://news.ixbk.net/").toString(),
      category: cat ? decode(cat[1]).trim() : "",
      time: time ? time[1] : "",
    });
  }
  return out;
}

async function ixbkDetail(url) {
  const html = await fetchText(url);
  const m = html.match(/<div class="article-content[^"]*"[^>]*>([\s\S]*?)<\/div>/);
  if (!m) return {};
  const text = stripTags(m[1]);
  if (!text || text.length < 10) return {};
  return { description: text.slice(0, 1200) };
}

function parseRss(xml) {
  const out = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[1];
    const title = stripTags((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").trim();
    const link = decode(((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "").trim());
    const descRaw = ((block.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || "")
      .replace(/^<!\[CDATA\[/, "")
      .replace(/\]\]>$/, "");
    const pub = ((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "").trim();
    if (!title) continue;
    out.push({
      title,
      url: link,
      description: stripTags(descRaw).slice(0, 800),
      category: "",
      time: pub ? new Date(pub).toLocaleString("zh-CN", { hour12: false }) : "",
    });
  }
  return out;
}

/* ---- 微博：访客 Cookie（免账号）+ weibo.com ajax 接口 ---- */

let weiboCookie = "";

async function weiboGuestCookie() {
  if (weiboCookie) return weiboCookie;
  const fp = JSON.stringify({
    os: "1",
    browser: "Chrome126,0,0,0",
    fonts: "undefined",
    screenInfo: "1920*1080*24",
    plugins: "",
  });
  const genRes = await fetch("https://passport.weibo.com/visitor/genvisitor", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: "https://passport.weibo.com/visitor/visitor",
    },
    body: new URLSearchParams({ cb: "gen_callback", fp }),
    signal: AbortSignal.timeout(15000),
  });
  const tid = (await genRes.text()).match(/"tid":"([^"]+)"/)?.[1];
  if (!tid) throw new Error("微博访客 tid 获取失败（可能被风控）");

  const inc = await fetchText(
    `https://passport.weibo.com/visitor/visitor?a=incarnate&t=${encodeURIComponent(
      tid
    )}&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=${Math.random()}`,
    { retry: 1, headers: { Referer: "https://passport.weibo.com/visitor/visitor" } }
  );
  const sub = inc.match(/"sub":"([^"]+)"/)?.[1];
  const subp = inc.match(/"subp":"([^"]+)"/)?.[1];
  if (!sub || !subp) throw new Error("微博访客 Cookie 获取失败");
  weiboCookie = `SUB=${sub}; SUBP=${subp};`;
  return weiboCookie;
}

async function weiboJson(url, referer = "https://weibo.com/") {
  const cookie = await weiboGuestCookie();
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Cookie: cookie,
      Referer: referer,
      Accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`微博接口 HTTP ${res.status}`);
  if (!text.trim().startsWith("{")) throw new Error("微博接口返回 HTML（被风控）");
  return JSON.parse(text);
}

const weiboStatus = (s) => {
  const u = s.user || {};
  const text = stripTags(String(s.text || ""));
  const id = String(s.idstr || s.id || "");
  const mblogid = String(s.mblogid || "");
  const uid = String(u.idstr || u.id || "");
  const t = s.created_at ? new Date(s.created_at) : null;
  return {
    title: text.replace(/\s+/g, " ").trim(),
    url: mblogid && uid ? `https://weibo.com/${uid}/${mblogid}` : `https://m.weibo.cn/detail/${id}`,
    description: `${text}\n\n作者：@${u.screen_name || ""}`,
    category: "微博线报",
    time: t && !Number.isNaN(t.getTime()) ? t.toLocaleString("zh-CN", { hour12: false }) : "",
  };
};

async function weiboSearch(keyword, limit) {
  const data = await weiboJson(
    `https://weibo.com/ajax/statuses/search?q=${encodeURIComponent(keyword)}&count=${Math.min(
      Math.max(limit, 5),
      30
    )}&page=1&feature=0`
  );
  const list = (data.statuses || []).map(weiboStatus).filter((r) => r.title);
  if (!list.length) throw new Error("微博搜索无结果（可能被风控）");
  return list.sort((a, b) => (a.time < b.time ? 1 : -1));
}

async function weiboHot(limit) {
  const data = await weiboJson("https://weibo.com/ajax/side/hotSearch");
  return (data?.data?.realtime || []).slice(0, limit).map((item) => ({
    title: `微博热搜：${item.word}`,
    url: `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${item.word}#`)}`,
    category: "微博热搜",
    time: "",
  }));
}

async function weiboHotTimeline(limit) {
  const data = await weiboJson(
    `https://weibo.com/ajax/feed/hottimeline?since_id=0&refresh=0&group_id=102803&containerid=102803&extparam=discover%7Cnew_feed&max_id=0&count=${Math.min(
      Math.max(limit, 5),
      30
    )}`
  );
  return (data.statuses || []).map(weiboStatus).filter((r) => r.title);
}

async function doubanGroup(group = "641274") {
  const html = await fetchText(`https://www.douban.com/group/${group}/`, { retry: 0 });
  const out = [];
  const re =
    /<a href="(https:\/\/www\.douban\.com\/group\/topic\/\d+\/)"[^>]*>([\s\S]{2,120}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = stripTags(m[2]).trim();
    if (!title || title.length < 4) continue;
    out.push({ title, url: m[1], category: "豆瓣小组", time: "" });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 归一化                                                              */
/* ------------------------------------------------------------------ */

const PLATFORMS = [
  ["京东", "京东"],
  ["jd.com", "京东"],
  ["3.cn", "京东"],
  ["淘宝", "淘宝"],
  ["天猫", "淘宝"],
  ["taobao", "淘宝"],
  ["tb.cn", "淘宝"],
  ["拼多多", "拼多多"],
  ["百亿补贴", "拼多多"],
  ["美团", "美团"],
  ["饿了么", "饿了么"],
  ["抖音", "抖音"],
  ["唯品会", "唯品会"],
  ["工行", "工行"],
];

const detectPlatform = (text) => {
  const t = String(text);
  for (const [k, v] of PLATFORMS) if (t.includes(k)) return v;
  return "";
};

const extractPrice = (text) => {
  const m = String(text).match(/(?:￥|¥)?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块|r\b)/i);
  if (m) return Number(m[1]);
  const m2 = String(text).match(/(?:到手|券后|实付)\s*(?:￥|¥)?\s*(\d+(?:\.\d{1,2})?)/);
  return m2 ? Number(m2[1]) : null;
};

const normalizeTitle = (t) =>
  String(t)
    .replace(/[\s，。！？、：；""''（）【】《》,.!?:;()[\]{}<>~～|/\\+*#@&^%$_-]/g, "")
    .toLowerCase();

function isDuplicate(title, pool) {
  const norm = normalizeTitle(title);
  if (!norm) return false;
  const tri = (s) => {
    const set = new Set();
    for (let i = 0; i <= s.length - 3; i++) set.add(s.slice(i, i + 3));
    return set;
  };
  const A = tri(norm);
  for (const other of pool) {
    const B = tri(normalizeTitle(other));
    let inter = 0;
    for (const t of A) if (B.has(t)) inter++;
    const union = A.size + B.size - inter;
    if (union && inter / union >= 0.82) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 抓取主流程                                                          */
/* ------------------------------------------------------------------ */

async function collect() {
  const t0 = Date.now();
  const startedAt = new Date().toLocaleString("zh-CN", { hour12: false });
  let rows = [];

  if (OPT.source === "ixbk") {
    const html = await fetchText("https://news.ixbk.net/");
    rows = parseIxbkList(html).slice(0, OPT.limit);
    if (OPT.detail) {
      process.stdout.write(C.dim + "  详情页抓取中" + C.reset);
      for (const row of rows.slice(0, 8)) {
        try {
          const detail = await ixbkDetail(row.url);
          Object.assign(row, detail);
        } catch (err) {
          process.stdout.write(C.yellow + ` !${(err.message || "").slice(0, 12)}` + C.reset);
        }
        process.stdout.write(C.dim + "." + C.reset);
        if (OPT.delay) await sleep(OPT.delay);
      }
      process.stdout.write("\n");
    }
  } else if (OPT.source === "sspai") {
    const xml = await fetchText("https://sspai.com/feed");
    rows = parseRss(xml).slice(0, OPT.limit);
  } else if (OPT.source === "weibo") {
    rows =
      OPT.mode === "hot"
        ? await weiboHot(OPT.limit)
        : OPT.mode === "timeline"
          ? await weiboHotTimeline(OPT.limit)
          : await weiboSearch(OPT.keyword, OPT.limit);
  } else if (OPT.source === "douban") {
    rows = (await doubanGroup()).slice(0, OPT.limit);
  } else {
    throw new Error(`未知 source：${OPT.source}（可选 ixbk / sspai / weibo / douban）`);
  }

  // 归一化 + 去重
  const kept = [];
  let dup = 0;
  const seenUrl = new Set();
  const EXCLUDE_CATEGORY = /公告|教程|关于本站/;
  const EXCLUDE_TITLE = /更新汇总|站点公告|免责声明/;

  for (const row of rows) {
    if (!row.title) continue;
    if (EXCLUDE_CATEGORY.test(row.category || "")) {
      dup++;
      continue;
    }
    if (EXCLUDE_TITLE.test(row.title)) {
      dup++;
      continue;
    }
    if (
      OPT.source === "weibo" &&
      /代跑|代肝|超话|接单|兼职|刷单|加V|\/\/@|抽奖|复活|助力|接龙|互粉/.test(row.title)
    ) {
      dup++;
      continue;
    }
    if (row.url && seenUrl.has(row.url)) {
      dup++;
      continue;
    }
    if (
      isDuplicate(
        row.title,
        kept.map((k) => k.title)
      )
    ) {
      dup++;
      continue;
    }
    if (row.url) seenUrl.add(row.url);
    kept.push({
      ...row,
      platform: row.platform || detectPlatform(`${row.title} ${row.description || ""}`),
      price: row.price ?? extractPrice(`${row.title} ${row.description || ""}`),
    });
  }

  return { kept, dup, elapsed: ((Date.now() - t0) / 1000).toFixed(1), startedAt };
}

/* ------------------------------------------------------------------ */
/* 输出                                                                */
/* ------------------------------------------------------------------ */

function printTable(items) {
  const header = ["#", "时间", "栏目", "平台", "价格", "标题", "域名"];
  const widths = [3, 12, 10, 6, 8, 46, 24];
  const line = (cells, color = "") =>
    color + cells.map((c, i) => pad(c, widths[i])).join(" │ ") + C.reset;

  console.log(C.dim + line(header) + C.reset);
  console.log(C.dim + widths.map((w) => "─".repeat(w)).join("─┼─") + C.reset);

  items.forEach((it, i) => {
    let host = "";
    try {
      host = new URL(it.url).host.replace(/^www\./, "");
    } catch {
      host = "";
    }
    const time = (it.time || "").replace(/^\d{4}-/, "").slice(0, 11) || "—";
    console.log(
      line(
        [
          i + 1,
          time,
          clip(it.category || "—", widths[2]),
          it.platform || "—",
          it.price ? `${it.price}` : "—",
          clip(it.title, widths[5]),
          clip(host, widths[6]),
        ],
        i % 2 ? C.reset : C.reset
      )
    );
  });
}

/* ------------------------------------------------------------------ */

(async () => {
  console.log(
    `${C.cyan}${C.bold}线报局抓取器${C.reset} ${C.dim}source=${OPT.source} limit=${OPT.limit} detail=${OPT.detail}${C.reset}`
  );

  let result;
  try {
    result = await collect();
  } catch (err) {
    console.error(`${C.red}抓取失败：${err.message}${C.reset}`);
    process.exit(1);
  }

  const { kept, dup, elapsed, startedAt } = result;

  if (OPT.json) {
    console.log(JSON.stringify(kept, null, 2));
  } else {
    printTable(kept);
  }

  const withPrice = kept.filter((k) => k.price).length;
  const withDetail = kept.filter((k) => (k.description || "").length > 30).length;
  console.log(
    `\n${C.green}✓${C.reset} 抓到 ${C.bold}${kept.length}${C.reset} 条` +
      `${C.dim}（原始 ${kept.length + dup}，去重 ${dup}）${C.reset}` +
      ` · 带价格 ${withPrice} · 带正文 ${withDetail} · 耗时 ${elapsed}s · ${startedAt}`
  );

  // 保存 JSON
  const dir = path.join(process.cwd(), "scraped");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const file = OPT.save || path.join(dir, `${OPT.source}-${stamp}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      { source: OPT.source, fetchedAt: new Date().toISOString(), count: kept.length, items: kept },
      null,
      2
    )
  );
  console.log(`${C.dim}→ 已保存 ${path.relative(process.cwd(), file)}${C.reset}`);

  // 推送到站点
  if (OPT.push) {
    if (!OPT.token) {
      console.error(`${C.yellow}跳过推送：缺少 --token 或 WORKER_TOKEN${C.reset}`);
      return;
    }
    try {
      const res = await fetch(OPT.push, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-worker-token": OPT.token },
        body: JSON.stringify({
          sourceName: `外部抓取 · ${OPT.source}`,
          channelSlug:
            OPT.source === "sspai"
              ? "sspai"
              : OPT.source === "weibo"
                ? "weibo-search"
                : "xianbaoku",
          sourceUrl:
            OPT.source === "ixbk"
              ? "https://news.ixbk.net/"
              : OPT.source === "weibo"
                ? "https://weibo.com/"
                : "",
          items: kept.map((k) => ({
            title: k.title,
            url: k.url,
            description: k.description,
            category: k.category,
            platform: k.platform,
            price: k.price,
          })),
        }),
        signal: AbortSignal.timeout(60000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      console.log(
        `${C.green}✓${C.reset} 推送到站点：新增 ${C.bold}${data.added}${C.reset} 条，跳过 ${data.skipped} 条` +
          `${data.ids?.length ? C.dim + `（ids: ${data.ids.join(",")}）` + C.reset : ""}`
      );
    } catch (err) {
      console.error(`${C.red}推送失败：${err.message}${C.reset}`);
    }
  }
})();
