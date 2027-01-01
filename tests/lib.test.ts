import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import initSqlJs from "sql.js";

import { findDuplicate, normalize, similarity } from "../src/lib/dedupe.ts";
import { detectDisplayDuplicates } from "../src/lib/dedupe-display.ts";
import {
  duplicateScore,
  prepareTitle,
  priceMismatch,
  similarityPrepared,
} from "../src/lib/dedupe.ts";
import {
  addCjx8DedupePosts,
  buildCjx8DedupeIndex,
  cjx8DedupeKey,
  cjx8DedupeTitle,
  findCjx8DuplicateMatches,
  findCjx8DuplicateMatchesPrepared,
  matchCjx8DedupeIndex,
  prepareCjx8Candidate,
  resolveCjx8DuplicateMatches,
} from "../src/lib/dedupe-cjx8.ts";
import {
  detectPlatform,
  extractPrice,
  extractPriceFromContent,
  hasRisk,
  ruleTitle,
} from "../src/lib/ai.ts";
import { isAllowedUrl } from "../src/lib/allowlist.ts";
import { assertPublicUrl } from "../src/lib/ssrf.ts";
import { parseStamp, relativeTime, stamp } from "../src/lib/format.ts";
import { escapeHtml, excerpt, plainText, renderContent, stripTags } from "../src/lib/html.ts";
import { peekRateLimit, rateLimit } from "../src/lib/ratelimit.ts";
import {
  checkAdminLoginLimit,
  checkSendCodeLimit,
  checkSubscribeLimit,
} from "../src/lib/login-limits.ts";
import { tryLock, lockState } from "../src/lib/lock.ts";
import { cached, invalidateReadCache } from "../src/lib/cache.ts";
import { pickChannelSlug } from "../src/lib/routing.ts";
import { purgeDemoOnce } from "../src/lib/demo-purge.ts";
import { DEFAULT_DEAL_PATTERN, hasDealSignal } from "../src/lib/deal-signal.ts";
import { cleanDetailText, looksPolluted } from "../src/lib/detail-text.ts";

test("去重：归一化忽略标点与大小写", () => {
  assert.equal(normalize("京东 抽纸24包，29.9元！"), "京东抽纸24包299元");
  assert.ok(similarity("京东抽纸24包 29.9元", "京东 抽纸24包 29.9 元") > 0.9);
  assert.ok(similarity("京东抽纸24包", "拼多多芒果5斤") < 0.3);
});

test("去重：相似标题能命中", () => {
  const recent = [{ id: 1, title: "京东抽纸24包 到手29.9元" }];
  const hit = findDuplicate("京东 抽纸24包 到手29.9 元", recent);
  assert.ok(hit && hit.id === 1);
  assert.equal(findDuplicate("拼多多金煌芒5斤 19.9", recent), null);
});

test("去重：同款不同价不判重（价格差超15%或数字集合不相交）", () => {
  // 只有标题（无 price 字段）→ 走标题数字集合：{29.9} 与 {19.9} 不相交，且相似度本来就高
  const recent = [{ id: 1, title: "京东抽纸24包 券后29.9元" }];
  assert.equal(findDuplicate("京东抽纸24包 券后19.9元", recent), null);
  // 传了 price 字段 → 走价格差：10/29.9 ≈ 33% > 15%
  assert.equal(
    findDuplicate(
      "京东抽纸24包 券后19.9元",
      [{ id: 1, title: "京东抽纸24包", price: 29.9 }],
      0.82,
      {
        price: 19.9,
      }
    ),
    null
  );
});

test("去重：同标题同价仍判重", () => {
  const recent = [{ id: 1, title: "京东抽纸24包 券后29.9元" }];
  const hit = findDuplicate("京东抽纸24包 券后29.9元", recent);
  assert.ok(hit && hit.id === 1);
  assert.ok(
    findDuplicate(
      "京东抽纸24包 券后29.9元",
      [{ id: 1, title: "京东抽纸24包 券后29.9元", price: 29.9 }],
      0.82,
      {
        price: 29.9,
      }
    )
  );
});

test("标题压缩：去表情链接、保留价格", () => {
  const title = ruleTitle("🔥京东羊毛线报：抽纸24包 29.9元 https://u.jd.com/abc [图]");
  assert.ok(!title.includes("http"));
  assert.ok(title.includes("29.9"));
  assert.ok([...title].length <= 31);
});

test("平台与价格抽取", () => {
  assert.equal(detectPlatform("天猫超市 抽纸 29.9"), "淘宝");
  assert.equal(detectPlatform("拼多多百亿补贴"), "拼多多");
  assert.equal(extractPrice("到手 29.9 元"), 29.9);
  assert.equal(extractPrice("【¥42.34起】洗发水"), 42.34);
  assert.equal(extractPrice("没有价格"), null);
});

test("价格抽取：原价/划线价不再被当成到手价，强到手语境优先", () => {
  // 强到手语境优先于符号价/单位价，原价出现在前面也不干扰
  assert.equal(extractPrice("原价¥199 到手¥39"), 39);
  assert.equal(extractPrice("原价199元 券后39元"), 39);
  // 只有原价语境 → 宁缺毋滥，不能返回 199
  assert.equal(extractPrice("原价¥199"), null);
  assert.equal(extractPrice("原价 199元"), null, "裸 N元 同样要跳过原价标签");
  assert.equal(extractPrice("市场价¥299 运费¥10"), null, "全是非到手标签时不得返回任何数字");
  // 量词误抽（到手2件）与 extractPriceFromContent 同一口径：取券后 19.9
  assert.equal(extractPrice("到手2件 券后19.9元"), 19.9);
  assert.equal(extractPriceFromContent("原价¥199 到手¥39"), 39);
  assert.equal(extractPriceFromContent("原价¥199"), null);
});

test("风险词过滤", () => {
  assert.equal(hasRisk("正规羊毛线报"), false);
  assert.equal(hasRisk("代开发票 套现"), true);
});

test("转链白名单：平台域放行，其他拒绝", () => {
  assert.equal(isAllowedUrl("https://u.jd.com/abc"), true);
  assert.equal(isAllowedUrl("https://s.click.taobao.com/x"), true);
  assert.equal(isAllowedUrl("https://evil.example.com/x"), false);
  assert.equal(isAllowedUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedUrl("http://127.0.0.1/"), false);
  // 采集源域名可动态扩展
  assert.equal(isAllowedUrl("https://news.ixbk.net/a.html", ["news.ixbk.net"]), true);
});

test("SSRF：内网与本机地址被拒绝", () => {
  assert.throws(() => assertPublicUrl("http://127.0.0.1:3000/"), /本机|内网/);
  assert.throws(() => assertPublicUrl("http://10.0.0.8/feed"), /内网/);
  assert.throws(() => assertPublicUrl("http://169.254.169.254/latest/meta-data"), /内网/);
  assert.throws(() => assertPublicUrl("file:///etc/passwd"), /http/);
  assert.doesNotThrow(() => assertPublicUrl("https://sspai.com/feed"));
});

test("HTML：转义与富文本渲染都不可注入脚本", () => {
  assert.equal(
    escapeHtml('<script>"x"&</script>'),
    "&lt;script&gt;&quot;x&quot;&amp;&lt;/script&gt;"
  );
  const rendered = renderContent('<img src=x onerror="alert(1)">\nhttps://u.jd.com/abc');
  assert.ok(!rendered.includes("<img"));
  assert.ok(rendered.includes("&lt;img"));
  assert.ok(rendered.includes('href="https://u.jd.com/abc"'));
  assert.ok(rendered.includes('rel="nofollow noopener noreferrer"'));
});

test("HTML：紧贴中文的多条短链不串成一条错链，并按步骤分段", () => {
  // 淘宝转发文案的典型形态：整行无换行、短链前后紧贴中文与 ①② 序号。
  // 旧 URL_RE 用 [^\s<>"']+，会把「卫衣https://…①拍1件…https://…」整串塞进 href，
  // 用户点开是淘宝「页面不存在」。
  const out = renderContent(
    "乔丹卫衣①拍1件，卫衣https://m.tb.cn/h.jQc8iSU②拍1件，凑后可退https://m.tb.cn/h.j9sOzjv"
  );
  const hrefs = [...out.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ["https://m.tb.cn/h.jQc8iSU", "https://m.tb.cn/h.j9sOzjv"]);
  // 序号不能留在 href 里，并且要另起一段（①② 是步骤符）
  assert.ok(out.includes("<p>②拍1件，凑后可退"));
});

test("HTML：URL 紧跟全角标点/中文时 href 只含链接本身", () => {
  const out = renderContent("下单:https://m.tb.cn/h.jWaZKWz【页面价136-到手74】买它");
  assert.ok(out.includes('href="https://m.tb.cn/h.jWaZKWz"'));
  assert.ok(out.includes("下单:<br />"), "链接前要断行");
  assert.ok(out.includes("【页面价136-到手74】"));
});

test("HTML：超长联盟链接改平台短标签，短链仍显示原地址", () => {
  const longUrl = `https://s.click.taobao.com/t?union_lens=${"a".repeat(200)}`;
  const out = renderContent(`领券${longUrl}结束，短链https://m.tb.cn/h.jQc8iSU`);
  // href 与 title 都是完整地址
  assert.ok(out.includes(`href="${longUrl}"`));
  assert.ok(out.includes(`title="${longUrl}"`));
  // 长链正文用平台短标签，不再铺满整段
  assert.ok(out.includes(">前往淘宝 · 打开链接</a>"));
  assert.ok(!out.includes(`>${longUrl}</a>`));
  // 短链保持明文，便于复制
  assert.ok(out.includes(">https://m.tb.cn/h.jQc8iSU</a>"));
  assert.ok(!out.includes('title="https://m.tb.cn/h.jQc8iSU"'));
});

test("HTML：stripTags / plainText 处理 RSS 富文本", () => {
  assert.equal(stripTags("<p>你好<br/>世界</p>"), "你好\n世界");
  const text = plainText("<b>京东</b> 抽纸 29.9 元 " + "长".repeat(400), 20);
  assert.ok(text.length <= 21);
  assert.ok(text.includes("京东"));
});

test("HTML：摘要截断不拆代理对，SSR HTML 与客户端值一致", () => {
  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  // 第 80 个码元正好落在 emoji 的高位代理项上（复现线上 id=14931 的 data-tooltip）：
  // 旧实现 slice(0, 80) 会丢掉低位代理项，HTML 经 UTF-8 传成 U+FFFD，
  // 而 flight 里的 \ud83d 在浏览器仍还原成孤立代理项 → hydration 属性不匹配。
  const tip = plainText("a".repeat(79) + "😀尾", 80);
  assert.equal(tip, "a".repeat(79) + "…");
  assert.ok(!hasLoneSurrogate(tip));

  const html = `<li data-tooltip="${escapeHtml(tip)}"></li>`;
  assert.equal(Buffer.from(html, "utf8").toString("utf8"), html, "UTF-8 线路往返不能改写属性");

  // excerpt 会在 plainText 之后再截一次，同样不能切在代理对中间
  const ex = excerpt("a".repeat(109) + "😀尾", 110);
  assert.equal(ex, "a".repeat(109) + "…");
  assert.ok(!hasLoneSurrogate(ex));

  // 输入本身带孤立代理项（脏数据）时也要产出 UTF-8 安全字符串
  assert.equal(plainText("a\uD83Db", 80), "ab");
  assert.ok(!hasLoneSurrogate(excerpt("a\uDC00b", 110)));
});

test("限流：窗口内放行 N 次，超出拒绝", () => {
  const key = `t-${Date.now()}`;
  for (let i = 0; i < 3; i++) assert.equal(rateLimit(key, 3, 60_000).ok, true);
  const blocked = rateLimit(key, 3, 60_000);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter >= 1);
});

test("采集锁：同 owner 互斥，不同 owner 可并行", () => {
  const a = tryLock("test-owner-a");
  assert.ok(a);
  assert.equal(lockState().busy, true);

  // 修复前这里是单全局锁：跑 A 源时任何其它源都拿到 null，
  // 表现为「大量采集任务被 busy 跳过」，所以不同 owner 必须能同时持锁。
  const b = tryLock("test-owner-b");
  assert.ok(b);

  // 同一个 owner 重复加锁仍然要被拒绝
  assert.equal(tryLock("test-owner-a"), null);

  b?.();
  a?.();
  assert.equal(lockState().busy, false);
});

test("读缓存：命中后不再执行取数函数，写操作可清空", async () => {
  invalidateReadCache();
  let calls = 0;
  const fn = async () => {
    calls++;
    return { value: calls };
  };
  const a = await cached("k", 1000, fn);
  const b = await cached("k", 1000, fn);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  invalidateReadCache();
  await cached("k", 1000, fn);
  assert.equal(calls, 2);
});

test("时间格式：刚刚 / 分钟前", () => {
  // 必须用 stamp()（站点时区）生成字符串：用 new Date() 的本地字段拼，
  // 在 UTC runner 上会被按 Asia/Shanghai 解释成 8 小时前（CI 假红）。
  const stampStr = stamp();
  assert.equal(relativeTime(stampStr), "刚刚");
  assert.ok(parseStamp(stampStr).getTime() <= Date.now());
});

test("频道路由：作者优先于栏目，未知作者回落栏目，都不认识返回 undefined", () => {
  // 作者命中（微博线报栏目里混着多个博主）
  assert.equal(pickChannelSlug("微博线报", "白菜省钱君"), "baicai");
  assert.equal(pickChannelSlug("微博线报", "披着羊毛的魔鬼"), "mogui");
  // 作者有别名
  assert.equal(pickChannelSlug(undefined, "拼夕夕零食bot"), "xixi");
  // 作者不认识 → 看栏目
  assert.equal(pickChannelSlug("豆瓣线报-买组", "momo"), "douban-mai");
  assert.equal(pickChannelSlug("小嘀咕", ""), "xiaodigu");
  // 都不认识 → 由调用方回落到源默认频道
  assert.equal(pickChannelSlug("未知栏目", "路人甲"), undefined);
  assert.equal(pickChannelSlug(undefined, undefined), undefined);
});

test("采集质量门：论坛闲聊帖被过滤，优惠帖保留", () => {
  assert.ok(DEFAULT_DEAL_PATTERN.length > 10);
  for (const title of [
    "清风抽纸24包 13元",
    "88元dy抖音劵包不限新号",
    "满199减30 叠加店铺券",
    "到手29.9 免邮",
  ]) {
    assert.ok(hasDealSignal(title), `应保留：${title}`);
  }
  for (const title of [
    "ios 27可以地区了",
    "20点",
    "狗黄金一入就是高位 年初亏了一万多",
    "兄弟们 18pro max值得入手吗",
  ]) {
    assert.ok(!hasDealSignal(title), `应过滤：${title}`);
  }
});

test("正文清洗：去掉面包屑/版权/评论/内联脚本噪声", () => {
  const raw = [
    "首页/微博线报/果蔬/文章",
    "云南白药 养元青洗发水生姜500ml 凑37左右",
    "",
    "查看原文原文收藏文章收藏复制文案复制",
    "版权说明：本站为免费线报整合平台，内容快照源自网络",
    "本文由系统自动重新抓取更新于2026-11-03 21:49:28",
    "评论列表1 条",
    "window.xbCmtImgLogin=0;",
    "欢迎您发表评论：取消回复",
    "交流列表",
  ].join("\n");

  const out = cleanDetailText(raw);
  assert.ok(out.includes("云南白药"), "正文要保留");
  for (const junk of ["首页/", "版权说明", "抓取更新", "评论列表", "window.xbCmt", "交流列表"]) {
    assert.ok(!out.includes(junk), `应清掉：${junk}`);
  }
  assert.ok(looksPolluted(raw), "旧内容可被识别为脏数据");
  assert.ok(!looksPolluted(out), "清洗后不再被判脏");
});

test("正文清洗：含 URL 的「查看原文」行保留，纯占位行仍删除", () => {
  const raw = [
    "查看原文原文收藏文章收藏复制文案复制",
    "查看原文 https://item.jd.com/100012043978.html",
    "原文收藏 https://coupon.m.jd.com/coupons/show.action?linkKey=ABC",
    "云南白药 养元青洗发水",
  ].join("\n");
  const out = cleanDetailText(raw);
  assert.ok(out.includes("https://item.jd.com/100012043978.html"), "外链明文不能被整行删掉");
  assert.ok(out.includes("https://coupon.m.jd.com/coupons/show.action?linkKey=ABC"));
  assert.ok(!out.includes("查看原文原文收藏文章收藏复制文案复制"), "纯占位行仍要清掉");
  assert.ok(out.includes("云南白药"), "正常正文不受影响");
});

test("正文清洗：含 URL 的模板噪声行仍按原规则删除", () => {
  const raw = [
    "首页/微博线报/果蔬/文章 https://news.ixbk.net/a.html",
    "版权说明：https://news.ixbk.net/copyright",
    'var u="https://evil.example.com/x"',
    "查看原文原文收藏文章收藏复制文案复制",
    "云南白药 养元青洗发水",
  ].join("\n");
  const out = cleanDetailText(raw);
  assert.ok(!out.includes("首页/微博线报"), "含 URL 的面包屑仍是噪声");
  assert.ok(!out.includes("版权说明"), "含 URL 的版权行仍是噪声");
  assert.ok(!out.includes("var u="), "含 URL 的脚本残片仍是噪声");
  assert.ok(!out.includes("查看原文原文收藏文章收藏复制文案复制"));
  assert.ok(out.includes("云南白药"), "正常正文不受影响");
});

test("演示数据清理：清掉种子与演示源产出并打标记，真实内容不动（幂等）", async () => {
  const SQL = await initSqlJs({
    wasmBinary: Uint8Array.from(fs.readFileSync("node_modules/sql.js/dist/sql-wasm.wasm")).buffer,
  });
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, source_name TEXT NOT NULL DEFAULT '', fingerprint TEXT);
    CREATE TABLE post_links (post_id INTEGER NOT NULL);
    CREATE TABLE link_clicks (post_id INTEGER NOT NULL);
    CREATE TABLE comments (post_id INTEGER NOT NULL);
    CREATE TABLE favorites (post_id INTEGER NOT NULL);
    CREATE TABLE read_marks (post_id INTEGER NOT NULL);
    CREATE TABLE push_logs (post_id INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sources (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE source_runs (source_id INTEGER NOT NULL);
    CREATE TABLE channels_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  db.run(`INSERT INTO posts (source_name, fingerprint) VALUES
    ('蘑菇小牙牙', 'seed-yaya-1'),
    ('演示源 · 京东好价', 'demo-1'),
    ('线报酷 · 最新线报', 'real-1')`);
  db.run(`INSERT INTO post_links (post_id) VALUES (1), (2), (3)`);
  db.run(`INSERT INTO sources (name) VALUES ('演示源 · 京东好价'), ('线报酷 · 最新线报')`);
  db.run(`INSERT INTO source_runs (source_id) VALUES (1), (1), (2)`);

  const first = purgeDemoOnce(db);
  assert.deepEqual(first, { posts: 2, sources: 1 });
  const count = (sql: string) => Number(db.exec(sql)[0]?.values?.[0]?.[0] ?? 0);
  assert.equal(count("SELECT COUNT(*) FROM posts"), 1, "只留真实内容");
  assert.equal(count("SELECT COUNT(*) FROM post_links"), 1, "依赖行按 post_id 一起清");
  assert.equal(count("SELECT COUNT(*) FROM sources"), 1, "演示源删除，真实源保留");
  assert.equal(
    count("SELECT COUNT(*) FROM source_runs WHERE source_id = 1"),
    0,
    "演示源运行记录清空"
  );
  assert.equal(
    count("SELECT COUNT(*) FROM channels_meta WHERE k = 'demo_purged'"),
    1,
    "写入一次性标记"
  );

  // 二次执行：标记已存在，直接返回，不再动库
  assert.deepEqual(purgeDemoOnce(db), { posts: 0, sources: 0 });
  assert.equal(count("SELECT COUNT(*) FROM posts"), 1);
});

test("发码限流：同一邮箱 60 秒冷却跨 IP 生效", () => {
  const email = `send-${Date.now()}@example.com`;
  assert.equal(checkSendCodeLimit("203.0.113.1", email), true);
  assert.equal(checkSendCodeLimit("203.0.113.2", email), false, "换 IP 也不能给同一邮箱连发");
});

test("后台登录限流：ip=local 时全站桶仍生效", () => {
  for (let i = 0; i < 20; i++) assert.equal(checkAdminLoginLimit("local"), true);
  assert.equal(checkAdminLoginLimit("local"), false, "默认部署不能再无限爆破");
});

test("发码限流：冷却拒绝时不消耗单邮箱小时配额", () => {
  const email = `precheck-${Date.now()}@example.com`;
  assert.equal(checkSendCodeLimit("198.51.100.1", email), true);
  for (let i = 0; i < 5; i++) {
    assert.equal(checkSendCodeLimit("198.51.100.2", email), false);
  }
  // 逐层「检查即扣」的旧实现会在这里把 3 次配额扣光，预检实现必须仍有余量
  assert.equal(peekRateLimit(`login-send:email:${email}`, 3, 60 * 60_000), true);
});

test("订阅限流：同一邮箱换 IP 仍被拒，且 ip=local 时单邮箱桶仍生效", () => {
  const email = `sub-${Date.now()}@example.com`;
  assert.equal(checkSubscribeLimit("203.0.113.10", email), true);
  assert.equal(checkSubscribeLimit("203.0.113.11", email), true);
  assert.equal(checkSubscribeLimit("203.0.113.12", email), true);
  // 第 4 次换 IP：单邮箱小时桶已耗尽，必须拒绝（旧实现只有 IP 桶会放行）
  assert.equal(checkSubscribeLimit("203.0.113.13", email), false);
  // ip=local（未配 TRUST_PROXY）时 per-IP 桶跳过，但单邮箱桶仍挡得住轰炸
  const email2 = `sublocal-${Date.now()}@example.com`;
  for (let i = 0; i < 3; i++) assert.equal(checkSubscribeLimit("local", email2), true);
  assert.equal(checkSubscribeLimit("local", email2), false);
});

import {
  stripExpandPlaceholder,
  isTruncatedSnapshot,
  monetizedLinks,
  partitionCtaLinks,
  dedupeCtaByLabel,
  shouldShowPromotionTag,
  expandTarget,
} from "../src/lib/post-cta.ts";
import { isMonetizableTarget } from "../src/lib/shop-link.ts";

test("展开占位：必胜客类文本剥掉尾部「...展开」且保留主要文字", () => {
  const raw = "必胜客 59 元双人餐，两份主食加饮品，全国门店通用\n...展开";
  const out = stripExpandPlaceholder(raw);
  assert.ok(!out.includes("展开"), "占位控件文案不能留在正文里");
  assert.ok(out.includes("必胜客"), "主要文字必须保留");
  assert.ok(out.includes("59 元双人餐"), "价格与商品信息必须保留");
});

test("展开占位：无占位原样返回，正文中间的「展开」二字不误删", () => {
  const plain = "必胜客 59 元双人餐，全国门店通用";
  assert.equal(stripExpandPlaceholder(plain), plain);
  const mid = "展开后可见完整菜单：必胜客 59 元双人餐\n...展开";
  const out = stripExpandPlaceholder(mid);
  assert.ok(out.includes("展开后可见完整菜单"), "正文中间的「展开」是正常语义，不能删");
  assert.ok(!out.endsWith("...展开"));
  assert.ok(out.endsWith("59 元双人餐"));
});

test("截断快照：尾部省略号/展开占位判 true，含锚文本「网页链接」的正常详情正文判 false", () => {
  // 详情正文按设计保留「锚文本 + 绝对地址」，含「网页链接」不等于截断快照
  const normal = "必胜客 59 元双人餐，网页链接 https://item.jd.com/1.html，全国门店通用。";
  for (const s of [
    "必胜客 59 元双人餐..",
    "必胜客 59 元双人餐…",
    "必胜客 59 元双人餐…展开",
    "必胜客 59 元双人餐...展开全文",
    "必胜客 59 元双人餐...查看全文",
  ]) {
    assert.equal(isTruncatedSnapshot(s), true, `应判截断：${s}`);
  }
  assert.equal(isTruncatedSnapshot(normal), false);
  assert.equal(stripExpandPlaceholder(normal), normal);
});

test("展开占位：中间行的「...展开」也会被剥掉，正文两段都保留", () => {
  const raw = "第一段内容\n...展开\n第二段内容";
  const out = stripExpandPlaceholder(raw);
  assert.ok(!out.includes("展开"), "中间行的占位控件同样不能留在正文里");
  assert.ok(out.includes("第一段内容") && out.includes("第二段内容"));
});

test("正文清洗：cleanDetailText 剥掉尾部「...展开」", () => {
  const out = cleanDetailText("正文内容\n...展开");
  assert.ok(!out.includes("展开"), "上游截断占位不能进详情页正文");
  assert.ok(out.includes("正文内容"), "正文主体要保留");
});

test("变现链接：过滤非法 id、默认最多 3 条、保持原顺序", () => {
  const links = [
    { id: 0, label: "非法零" },
    { id: 11, label: "A" },
    { id: -3, label: "非法负数" },
    { id: 12, label: "B" },
    { id: 1.5, label: "非法小数" },
    { id: 13, label: "C" },
    { id: 14, label: "D" },
    { id: 15, label: "E" },
  ];
  assert.deepEqual(
    monetizedLinks(links).map((link) => link.id),
    [11, 12, 13]
  );
  assert.deepEqual(
    monetizedLinks(links, 2).map((link) => link.id),
    [11, 12]
  );
  assert.deepEqual(monetizedLinks(undefined), []);
});

test("展开目标：指向 /go/{第一条 id}，空链接返回 null，truncated 按快照判定", () => {
  const links = [
    { id: 42, label: "京东直达" },
    { id: 43, label: "淘宝直达" },
    { id: 0, label: "非法" },
  ];
  assert.deepEqual(expandTarget(links, "必胜客 59 元双人餐，全国门店通用，随时可退"), {
    href: "/go/42",
    truncated: false,
  });
  assert.deepEqual(expandTarget(links, "必胜客 59 元双人餐...展开"), {
    href: "/go/42",
    truncated: true,
  });
  assert.equal(expandTarget([], "正常正文"), null);
  assert.equal(expandTarget(undefined, "正常正文"), null);
});

test("主 CTA 判定：provider 优先，其次干净商品页；上游点击域/聚合站/微博/非法 URL 一律 false", () => {
  const cases: [string, string, boolean][] = [
    ["https://union-click.jd.com/jdc?e=&p=x", "jd", true],
    ["https://union-click.jd.com/jdc?e=&p=x", "", false],
    ["https://item.jd.com/100012043978.html", "", true],
    ["https://cjx8.com/post/1", "", false],
    ["https://news.ixbk.net/x", "", false],
    ["https://www.smzdm.com/p/1", "", false],
    ["https://weibo.com/1", "", false],
    ["https://p.pinduoduo.com/abc", "pdd", true],
    ["not a url", "", false],
  ];
  for (const [url, provider, expected] of cases) {
    assert.equal(isMonetizableTarget(url, provider), expected, `${provider || "(空)"} ${url}`);
  }
});

test("CTA 分流：非法 id 丢弃、保持顺序、两类各截断到 limit，source 不含已转链行", () => {
  const links = [
    { id: 1, label: "京东推广", target_url: "https://u.jd.com/abc1234", provider: "jd" },
    {
      id: 2,
      label: "京东商品页",
      target_url: "https://item.jd.com/100012043978.html",
      provider: "",
    },
    { id: 3, label: "聚合站", target_url: "https://cjx8.com/post/1" },
    { id: 4, label: "微博原文", target_url: "https://weibo.com/1" },
    { id: 0, label: "非法零", target_url: "https://item.jd.com/1.html" },
    { id: -1, label: "非法负数", target_url: "https://item.jd.com/2.html" },
  ];
  const { primary, source } = partitionCtaLinks(links);
  assert.deepEqual(
    primary.map((link) => link.id),
    [1, 2],
    "主 CTA 只留已转链行与干净商品页，且保持入参顺序"
  );
  assert.deepEqual(
    source.map((link) => link.id),
    [3, 4],
    "聚合站/微博进来源区，非法 id 被丢弃"
  );
  for (const link of source) {
    assert.ok(!(link.provider && link.provider.trim()), `来源区不能出现已转链行：${link.id}`);
  }

  const limited = partitionCtaLinks(links, 1);
  assert.equal(limited.primary.length, 1);
  assert.equal(limited.source.length, 1);
  assert.deepEqual(
    limited.primary.map((link) => link.id),
    [1]
  );

  assert.deepEqual(partitionCtaLinks(undefined), { primary: [], source: [] });
});

test("CTA 同文案去重：同 provider+同文案只留首条，不同文案与无文案按 URL 回退各自保留，入参不变", () => {
  const links = [
    {
      id: 1,
      label: "去京东购买",
      target_url: "https://union-click.jd.com/jdc?p=1",
      provider: "jd",
    },
    {
      id: 2,
      label: "去京东购买",
      target_url: "https://union-click.jd.com/jdc?p=2",
      provider: "jd",
    },
    {
      id: 3,
      label: "去京东购买",
      target_url: "https://union-click.jd.com/jdc?p=3",
      provider: "jd",
    },
    {
      id: 4,
      label: "去淘宝购买",
      target_url: "https://uland.taobao.com/x",
      provider: "tb",
    },
    { id: 5, label: "", target_url: "https://union-click.jd.com/jdc?a=1", provider: "jd" },
    { id: 6, label: "   ", target_url: "https://union-click.jd.com/jdc?a=2", provider: "jd" },
  ];
  const before = links.map((link) => ({ ...link }));
  assert.deepEqual(
    dedupeCtaByLabel(links).map((link) => link.id),
    [1, 4, 5, 6],
    "同 provider+同文案只留首条；不同文案与不同 URL 的无文案链接都保留，顺序不变"
  );
  assert.deepEqual(links, before, "不得修改入参数组");
  assert.deepEqual(dedupeCtaByLabel([]), [], "空数组返回空数组");
});

test("推广标签判定：仅 provider 去空白后非空才算推广链", () => {
  assert.equal(shouldShowPromotionTag("jd"), true);
  assert.equal(shouldShowPromotionTag(" tb "), true);
  assert.equal(shouldShowPromotionTag("pdd"), true);
  assert.equal(shouldShowPromotionTag(""), false);
  assert.equal(shouldShowPromotionTag("   "), false);
  assert.equal(shouldShowPromotionTag("\t\n"), false);
  assert.equal(shouldShowPromotionTag(undefined), false);
  assert.equal(shouldShowPromotionTag(null), false);
});

/* ---------------- 去重核心预处理 API（prepareTitle / duplicateScore / 闸门） ---------------- */

test("dedupe.prepareTitle / similarityPrepared：与 similarity 数值完全一致，原始标题数字在去 URL 前提取", () => {
  const pairs: Array<[string, string]> = [
    ["京东抽纸24包 29.9元", "京东 抽纸24包 29.9 元"],
    ["京东抽纸24包", "拼多多芒果5斤"],
    ["", "任意标题"],
    ["短", "短"],
    ["ab", "abc"],
  ];
  for (const [a, b] of pairs) {
    assert.equal(
      similarityPrepared(prepareTitle(a), prepareTitle(b)),
      similarity(a, b),
      `${a} vs ${b}`
    );
  }
  assert.deepEqual([...prepareTitle("短").grams], ["短"]);
  assert.deepEqual([...prepareTitle("").grams], []);
  assert.deepEqual([...prepareTitle("").numbers], []);

  const prepared = prepareTitle("京东好价纸巾24包 https://u.jd.com/abc123");
  assert.ok(prepared.numbers.has("24"), "标题正文数字必须被提取");
  assert.ok(prepared.numbers.has("123"), "数字集合取自原始标题（URL 去除前），URL 里的数字也在");
  assert.ok(!prepared.grams.has("http"), "三元组来自归一化后（去 URL）的文本");
});

test("dedupe.priceMismatch / duplicateScore：0.15 边界（等于放行、超过阻断）与 0 价按真实价格处理", () => {
  assert.equal(priceMismatch(undefined, 10), false);
  assert.equal(priceMismatch(null, 10), false);
  assert.equal(priceMismatch(10, undefined), false);
  assert.equal(priceMismatch(10, null), false);
  assert.equal(priceMismatch(undefined, undefined), false);
  assert.equal(priceMismatch(100, 85), false, "相对差恰好 15% 不阻断");
  assert.equal(priceMismatch(85, 100), false);
  assert.equal(priceMismatch(100, 84), true, "相对差 16% 必须阻断");
  assert.equal(priceMismatch(100, 118), true);
  assert.equal(priceMismatch(0, 0), false, "0 价不是空价，0 vs 0 不阻断");
  assert.equal(priceMismatch(0, 1), true, "0 与 1 相对差 100% 必须阻断");

  const t = "京东抽纸24包 券后29.9元";
  const p = prepareTitle(t);
  assert.equal(duplicateScore(p, prepareTitle(t), 100, 85), 1);
  assert.equal(duplicateScore(p, prepareTitle(t), 100, 84), null);
  assert.equal(duplicateScore(p, prepareTitle(t), 0, 0), 1);
  assert.equal(duplicateScore(p, prepareTitle(t), 0, 1), null);
  assert.equal(duplicateScore(p, prepareTitle(t)), 1, "两侧都不传价格走相似度");

  // 与 findDuplicate 同结果（价格边界逐项对照）
  const recent = [{ id: 1, title: t, price: 85 }];
  assert.equal(findDuplicate(t, recent, 0.82, { price: 100 })?.id, 1);
  assert.equal(findDuplicate(t, [{ id: 1, title: t, price: 84 }], 0.82, { price: 100 }), null);
  assert.equal(
    findDuplicate(t, [{ id: 1, title: t, price: 0 }], 0.82, { price: 0 })?.id,
    1,
    "0 价按真实价格参与比较，不得当空价跳过"
  );
  assert.equal(findDuplicate(t, [{ id: 1, title: t, price: 1 }], 0.82, { price: 0 }), null);
});

test("dedupe.duplicateScore：数字闸门不对称（仅 target 带数字且候选带数字且不相交才否决）", () => {
  // 36 字无数字长标题：仅差一位数字时相似度仍 >= 0.82，确保否决确实来自数字闸门
  const BASE = "京东自营好价纸巾限时抢购超值装整箱批发包邮到家品质保证官方旗舰店正品特惠";
  assert.equal(BASE.length, 36);
  const plain = prepareTitle(BASE);
  const numbered = prepareTitle(BASE + "29.9元");
  const other = prepareTitle(BASE + "19.9元");
  assert.equal(plain.numbers.size, 0);
  assert.deepEqual([...numbered.numbers], ["29.9"]);
  assert.deepEqual([...other.numbers], ["19.9"]);
  assert.ok(similarityPrepared(numbered, other) >= 0.82, "该对照的相似度本身已过 0.82 门槛");

  // target 无数字、候选有数字 → 放行，只看相似度
  assert.equal(duplicateScore(plain, numbered), similarityPrepared(plain, numbered));
  assert.ok(duplicateScore(plain, numbered)! >= 0.82);
  // target 有数字、候选无数字 → 放行（不对称：候选无数字不否决）
  assert.equal(duplicateScore(numbered, plain), similarityPrepared(numbered, plain));
  assert.ok(duplicateScore(numbered, plain)! >= 0.82);
  // 两侧都有数字且不相交 → 否决（相似度虽高也返回 null）
  assert.equal(duplicateScore(numbered, other), null);
  // 两侧数字有交集 → 放行
  const sameNum = prepareTitle(BASE + "29.9元 限时");
  assert.deepEqual([...sameNum.numbers], ["29.9"]);
  assert.equal(duplicateScore(numbered, sameNum), similarityPrepared(numbered, sameNum));

  // 与 findDuplicate 一致：target 无数字时不被候选数字集合否决
  const hit = findDuplicate(BASE, [{ id: 1, title: BASE + "29.9元" }]);
  assert.ok(hit && hit.id === 1);
  assert.equal(hit.score, similarityPrepared(plain, numbered));
  // target 有数字、候选数字不相交：即使相似度过线也不判重
  assert.equal(findDuplicate(BASE + "29.9元", [{ id: 1, title: BASE + "19.9元" }]), null);
  // target 有数字、候选无数字：放行
  assert.equal(findDuplicate(BASE + "29.9元", [{ id: 1, title: BASE }])?.id, 1);
});

test("dedupe.findDuplicate：与 duplicateScore 手工循环完全等价，同分保留输入顺序首个", () => {
  const manual = (
    title: string,
    recent: Array<{ id: number; title: string; price?: number | null }>,
    threshold = 0.82,
    current?: { price?: number | null }
  ) => {
    const target = prepareTitle(title);
    let best: { id: number; title: string; score: number } | null = null;
    for (const item of recent) {
      const score = duplicateScore(
        target,
        prepareTitle(item.title),
        current?.price ?? null,
        item.price ?? null
      );
      if (score !== null && score >= threshold && (!best || score > best.score)) {
        best = { id: item.id, title: item.title, score };
      }
    }
    return best;
  };
  const t = "京东抽纸24包 券后29.9元";
  const cases: Array<{
    recent: Array<{ id: number; title: string; price?: number | null }>;
    current?: { price?: number | null };
  }> = [
    { recent: [{ id: 1, title: t }] },
    { recent: [{ id: 1, title: "京东 抽纸24包 券后29.9 元" }] },
    { recent: [{ id: 1, title: t, price: 85 }], current: { price: 100 } },
    { recent: [{ id: 1, title: t, price: 84 }], current: { price: 100 } },
    { recent: [{ id: 1, title: t, price: 0 }], current: { price: 0 } },
    { recent: [{ id: 1, title: t, price: 1 }], current: { price: 0 } },
    { recent: [{ id: 1, title: "拼多多金煌芒5斤 19.9" }] },
    { recent: [{ id: 1, title: "京东自营好价纸巾24包" }] },
  ];
  for (const c of cases) {
    assert.deepEqual(
      findDuplicate(t, c.recent, 0.82, c.current),
      manual(t, c.recent, 0.82, c.current)
    );
  }

  // 同分并列：严格 `>` 保留输入顺序里的第一个（不是 id 最小）
  const tie = [
    { id: 9, title: t },
    { id: 2, title: t },
    { id: 5, title: t },
  ];
  assert.deepEqual(findDuplicate(t, tie), { id: 9, title: t, score: 1 });
  assert.deepEqual(findDuplicate(t, [...tie].reverse()), { id: 5, title: t, score: 1 });

  // 更高分在后也替换；返回原始 item.title（未归一化）
  const scored = findDuplicate("京东自营好价纸巾24包限", [
    { id: 1, title: "京东自营好价纸巾24包" },
    { id: 2, title: "京东自营好价纸巾24包限" },
  ]);
  assert.deepEqual(scored, { id: 2, title: "京东自营好价纸巾24包限", score: 1 });
});

test("dedupe.findDuplicate：返回原始标题文本，不返回归一化后的标题", () => {
  const raw = "京东 抽纸24包，券后29.9元！";
  const hit = findDuplicate(raw, [{ id: 3, title: raw }]);
  assert.deepEqual(hit, { id: 3, title: raw, score: 1 });
  assert.equal(hit?.title.includes(" "), true);
});

/* ---------------- cjx8 去重预处理/索引/计划 API ---------------- */

test("cjx8DedupeTitle / cjx8DedupeKey：按码点截断 30 字（不切半 emoji），key 先截断再归一化", () => {
  const emoji = "😀";
  const boundary = "a".repeat(29) + emoji + "尾巴";
  const cut = cjx8DedupeTitle(boundary);
  assert.equal(cut, "a".repeat(29) + emoji, "第 30 个码点是完整 emoji");
  assert.equal(Array.from(cut).length, 30);
  assert.equal(cut.length, 31, "emoji 占 2 个 UTF-16 码元，结果仍是完整字符");
  assert.equal(/\p{Extended_Pictographic}/u.test(cut), true);

  assert.equal(cjx8DedupeTitle(emoji.repeat(31)), emoji.repeat(30));
  assert.equal(Array.from(cjx8DedupeTitle(emoji.repeat(31))).length, 30);
  assert.equal(cjx8DedupeTitle("短标题"), "短标题");
  assert.equal(cjx8DedupeTitle(""), "");

  assert.equal(cjx8DedupeKey("  京东 抽纸24包，29.9元！ "), "京东抽纸24包299元");
  // 先截断 30 码点，再做归一化：第 31 个码点之后的内容不参与 key
  assert.equal(cjx8DedupeKey("京".repeat(30) + "！！多余"), "京".repeat(30));
  assert.equal(cjx8DedupeKey("！！，。"), "");
  // 30 字边界内的标点被归一化删掉（证明截断在归一化之前）
  assert.equal(cjx8DedupeKey("a".repeat(29) + "，" + "b"), "a".repeat(29));
});

test("findCjx8DuplicateMatchesPrepared：与 findCjx8DuplicateMatches 完全一致，分数降序、id 升序、保留 source_url", () => {
  const target = { title: "京东抽纸24包 券后29.9元", price: 29.9 };
  const candidates = [
    { id: 5, title: "京东抽纸24包 券后29.9元", price: 29.9, source_url: "https://example.com/5" },
    {
      id: 1,
      title: "京东 抽纸24包，券后29.9元！",
      price: 29.9,
      source_url: "https://www.cjx8.com/post/1",
    },
    { id: 3, title: "京东抽纸24包 券后29.9元", price: 25, source_url: "https://example.com/3" },
    { id: 4, title: "京东抽纸24包 券后19.9元", price: 29.9, source_url: "https://example.com/4" },
    { id: 2, title: "拼多多金煌芒5斤 19.9元", price: 29.9, source_url: null },
    {
      id: 6,
      title: "京东抽纸24包 券后29.9元 限",
      price: 29.9,
      source_url: "https://www.cjx8.com/post/6",
    },
  ];
  const plain = findCjx8DuplicateMatches(target, candidates);
  const prepared = findCjx8DuplicateMatchesPrepared(target, candidates.map(prepareCjx8Candidate));
  assert.deepEqual(prepared, plain);
  assert.deepEqual(
    prepared.map((m) => m.id),
    [1, 5, 6],
    "同分按 id 升序；id 3 被价格闸门挡住"
  );
  assert.equal(prepared[0].score, 1);
  assert.equal(prepared[1].score, 1);
  assert.ok(prepared[2].score >= 0.82 && prepared[2].score < 1, "id 6 分数略低排最后");
  assert.equal(prepared[0].source_url, "https://www.cjx8.com/post/1");
  assert.equal(prepared[1].source_url, "https://example.com/5");
  assert.equal(prepared[2].source_url, "https://www.cjx8.com/post/6");

  // 候选为空 / 无命中
  assert.deepEqual(findCjx8DuplicateMatches({ title: "显卡好价" }, candidates), []);
  assert.deepEqual(findCjx8DuplicateMatchesPrepared({ title: "显卡好价" }, []), []);

  // prepareCjx8Candidate 字段口径：title 原样、price 归一为 number|null、source_url 兜底空串
  const preparedOne = prepareCjx8Candidate({
    id: 7,
    title: "京东抽纸24包",
    price: undefined,
    source_url: null,
  });
  assert.equal(preparedOne.title, "京东抽纸24包");
  assert.equal(preparedOne.price, null);
  assert.equal(preparedOne.source_url, "");
  assert.equal(preparedOne.prepared.numbers.size, 1);
  assert.deepEqual(
    prepareCjx8Candidate({ id: 8, title: "标题", price: 0, source_url: "https://x.test" }),
    {
      id: 8,
      title: "标题",
      price: 0,
      source_url: "https://x.test",
      prepared: prepareTitle("标题"),
    }
  );
});

test("resolveCjx8DuplicateMatches：cjx8 优先保留、入站 cjx8 删非 cjx8、非 cjx8 入站不删只保留", () => {
  const cjx8 = "https://www.cjx8.com/post/123";
  const fake = "https://cjx8.com.evil.com/post/123";
  const plain = "https://example.com/p/9";

  // 1) 入站是 cjx8：命中里已有 cjx8 → 只删非 cjx8（含仿冒后缀），保留已有 cjx8
  assert.deepEqual(
    resolveCjx8DuplicateMatches(true, [
      { id: 11, source_url: plain },
      { id: 12, source_url: cjx8 },
      { id: 13, source_url: fake },
      { id: 14, source_url: plain },
    ]),
    { deleteIds: [11, 13, 14], keepId: 12 }
  );
  // 2) 入站是 cjx8 但命中无 cjx8 → 删掉全部非 cjx8，无 keepId（保留入站自身）
  assert.deepEqual(
    resolveCjx8DuplicateMatches(true, [
      { id: 21, source_url: plain },
      { id: 22, source_url: fake },
    ]),
    { deleteIds: [21, 22] }
  );
  assert.deepEqual(resolveCjx8DuplicateMatches(true, []), { deleteIds: [] });
  // 3) 入站不是 cjx8：不删任何帖，优先保留命中里的 cjx8（哪怕不是第一条），否则保留第一条
  assert.deepEqual(
    resolveCjx8DuplicateMatches(false, [
      { id: 31, source_url: plain },
      { id: 32, source_url: cjx8 },
      { id: 33, source_url: plain },
    ]),
    { deleteIds: [], keepId: 32 }
  );
  assert.deepEqual(
    resolveCjx8DuplicateMatches(false, [
      { id: 41, source_url: plain },
      { id: 42, source_url: fake },
    ]),
    { deleteIds: [], keepId: 41 }
  );
  assert.deepEqual(resolveCjx8DuplicateMatches(false, []), { deleteIds: [], keepId: undefined });
});

test("buildCjx8DedupeIndex / addCjx8DedupePosts / matchCjx8DedupeIndex：仅收 cjx8 来源且 key 非空，按归一化短标题分桶", () => {
  const posts = [
    {
      id: 1,
      title: "京东抽纸24包 29.9元",
      price: 29.9,
      source_url: "https://www.cjx8.com/post/1",
    },
    {
      id: 2,
      title: "京东 抽纸24包，29.9元！",
      price: 29.9,
      source_url: "https://cjx8.com/post/2",
    },
    { id: 3, title: "京东抽纸24包 29.9元", price: 29.9, source_url: "https://example.com/p/3" },
    {
      id: 4,
      title: "！！，。 https://x.test",
      price: 1,
      source_url: "https://www.cjx8.com/post/4",
    },
    { id: 5, title: "", price: null, source_url: "https://www.cjx8.com/post/5" },
    { id: 6, title: "显卡好价", price: null, source_url: null },
  ];
  const index = buildCjx8DedupeIndex(posts);
  assert.equal(index.size, 1, "非 cjx8 来源与空 key（纯标点/空串）不得入桶");
  const bucket = index.get(cjx8DedupeKey("京东抽纸24包 29.9元"))!;
  assert.deepEqual(
    bucket.map((c) => c.id),
    [1, 2]
  );

  // 追加：已有桶 push，新 key 建桶；同样的过滤规则
  addCjx8DedupePosts(index, [
    {
      id: 7,
      title: "京东抽纸24包 29.9元",
      price: 29.9,
      source_url: "https://www.cjx8.com/post/7",
    },
    { id: 8, title: "维达抽纸整箱", price: 39.9, source_url: "https://www.cjx8.com/post/8" },
    { id: 9, title: "维达抽纸整箱", price: 39.9, source_url: "https://example.com/p/9" },
  ]);
  assert.equal(index.size, 2);
  assert.deepEqual(
    index.get(cjx8DedupeKey("京东抽纸24包 29.9元"))!.map((c) => c.id),
    [1, 2, 7]
  );

  // 命中：key 完全相等的桶内精排（同分按 id 升序，source_url 原样带回）
  const hits = matchCjx8DedupeIndex(posts[0], index);
  assert.deepEqual(
    hits.map((m) => m.id),
    [1, 2, 7]
  );
  assert.equal(hits[0].score, 1);
  assert.equal(hits[0].source_url, "https://www.cjx8.com/post/1");
  assert.equal(hits[1].source_url, "https://cjx8.com/post/2");
  assert.equal(hits[2].source_url, "https://www.cjx8.com/post/7");

  // 价格差 >15%：桶内候选全部被价格闸门否决
  assert.deepEqual(matchCjx8DedupeIndex({ ...posts[0], price: 10 }, index), []);

  // 仅按归一化 key 命中：相邻但不相等的 key 不匹配；空 key 返回 []
  assert.deepEqual(
    matchCjx8DedupeIndex({ ...posts[0], title: "京东抽纸24包 29.9元 券后" }, index),
    []
  );
  assert.deepEqual(matchCjx8DedupeIndex({ id: 99, title: "！！，。" }, index), []);
  assert.deepEqual(
    matchCjx8DedupeIndex({ id: 99, title: "维达抽纸整箱", price: 39.9 }, index).map((m) => m.id),
    [8]
  );
});

test("detectDisplayDuplicates：只走价格闸门 + 相似度，不加数字闸门（数字集不相交也应命中）", () => {
  const base =
    "京东自营好价纸巾限时抢购超值装整箱批发包邮到家品质保证官方旗舰店正品特惠家庭实惠装家用实惠装居家日用必备好物推荐分享划算";
  const items = [
    { id: 10, title: `${base}24包装`, price: 9.9 },
    { id: 11, title: `${base}26包装`, price: 9.9 },
  ];
  const score = similarityPrepared(prepareTitle(items[0].title), prepareTitle(items[1].title));
  assert.ok(score >= 0.9, `夹具相似度应 >= 0.90，实际 ${score}`);
  assert.notEqual(prepareTitle(items[0].title).numbers.size, 0, "两条标题均应含数字");
  assert.equal(priceMismatch(items[0].price, items[1].price), false, "同价必须过价格闸门");
  const hits = detectDisplayDuplicates(items);
  assert.equal(hits.get(10)?.score, score, "display 路径不得套用入库的数字闸门");
  assert.equal(hits.get(11)?.score, score);
  assert.deepEqual(
    hits.get(10)?.peers.map((p) => p.id),
    [11]
  );
});

test("similar-posts 源码契约：复用 dedupe 的 priceMismatch + similarityPrepared，不另写数字闸门/阈值", () => {
  const src = fs.readFileSync(new URL("../src/lib/similar-posts.ts", import.meta.url), "utf8");
  assert.equal(src.includes("priceMismatch("), true);
  assert.equal(src.includes("similarityPrepared("), true);
  assert.equal(src.includes("duplicateScore"), false);
  assert.equal(src.includes("titleNumbers"), false);
  assert.equal(src.includes("const MIN_SCORE = 0.82;"), true);
  assert.equal(src.includes("getSimilarTitles(title, 60)"), true);
});
