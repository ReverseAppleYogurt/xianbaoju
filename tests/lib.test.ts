import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import initSqlJs from "sql.js";

import { findDuplicate, normalize, similarity } from "../src/lib/dedupe.ts";
import { detectPlatform, extractPrice, hasRisk, ruleTitle } from "../src/lib/ai.ts";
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
