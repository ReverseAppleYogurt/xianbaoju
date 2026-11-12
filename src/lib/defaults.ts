import type { Database } from "sql.js";
import { cleanDetailText, looksPolluted } from "./detail-text";
import { purgeDemoOnce } from "./demo-purge";
import { stamp, stampMinutesAgo } from "./format";

type ChannelSeed = {
  slug: string;
  name: string;
  prefix: string;
  color: string;
  grp: string;
  description: string;
};

const EXTRA_CHANNELS: ChannelSeed[] = [
  {
    slug: "xianbaoku",
    name: "线报酷",
    prefix: "酷",
    color: "#455a64",
    grp: "精选频道",
    description: "公开线报站聚合源，标题与原文链接均指向来源站，按 robots 协议低频抓取。",
  },
  {
    slug: "sspai",
    name: "少数派",
    prefix: "派",
    color: "#d32f2f",
    grp: "其他线报",
    description: "少数派 RSS，效率工具与数字生活相关的内容与优惠信息。",
  },
  {
    slug: "weibo-search",
    name: "微博搜索",
    prefix: "微",
    color: "#e6162d",
    grp: "微博线报",
    description: "免登录访客 Cookie 搜索微博「线报」关键词，按时间取最新博文。",
  },
  // 以下频道对应的博主内容来自「线报酷 · 微博线报」栏目，入库时按作者（data-louzhu）分流
  {
    slug: "wudi",
    name: "无敌",
    prefix: "敌",
    color: "#6d4c41",
    grp: "精选频道",
    description: "综合线报博主，整点活动与口令更新快。",
  },
  {
    slug: "youhui",
    name: "优惠女孩的日常",
    prefix: "惠",
    color: "#ec407a",
    grp: "微博线报",
    description: "日用百货与零食好价为主，常常带券后价。",
  },
  {
    slug: "tianya",
    name: "天涯花花",
    prefix: "花",
    color: "#8d6e63",
    grp: "微博线报",
    description: "猫超与京东日用囤货线报。",
  },
  {
    slug: "yaorao",
    name: "妖娆本娆",
    prefix: "娆",
    color: "#ab47bc",
    grp: "微博线报",
    description: "美妆与个护好价线报。",
  },
  {
    slug: "baigei",
    name: "白给王酸菜",
    prefix: "酸",
    color: "#66bb6a",
    grp: "微博线报",
    description: "白给/试用与免费申领类信息。",
  },
  {
    slug: "guangmang",
    name: "光芒呀shine",
    prefix: "芒",
    color: "#ffa726",
    grp: "微博线报",
    description: "综合羊毛线报，食品与日用居多。",
  },
  {
    slug: "xindruila",
    name: "辛德瑞拉小卖部",
    prefix: "辛",
    color: "#26a69a",
    grp: "微博线报",
    description: "母婴与家清品类好价。",
  },
  {
    slug: "maokuai",
    name: "羊毛快跑",
    prefix: "跑",
    color: "#5c6bc0",
    grp: "微博线报",
    description: "限时券与闪购活动线报。",
  },
];

/** 线报酷列表页的公共选择器：分类页与首页同构，额外带作者(data-louzhu)/价格(data-price)/失效标记 */
const IXBK_LIST_CONFIG = {
  item: "ul.new-post > li.article-list",
  title: "p.title a",
  titleAttr: "title",
  link: "p.title a",
  category: "span.badge-cat",
  author: "p.title a",
  authorAttr: "data-louzhu",
  priceAttr: "data-price",
  skipDead: true,
  excludeCategories: "线报酷-公告",
  detail: true,
  detailSelector: ".article-content",
};

/**
 * 对标站（cjx8.com）的频道页是公开的结构化列表：li[data-id] 带原文 tooltip、
 * 精确 data-time、平台，分页 `?cat=17&page=2` 也开放。当成「补充源」采，
 * 不碰登录态：标题保留其压缩重写版本，正文优先用详情页，时间用原文时间，
 * source_url 指向对方帖子页，来源名写明出处。
 *
 * 必须抓详情页：列表的 `data-tooltip` 是站方截断过的快照（2026-11-11 实测 20 条里
 * 95% 把链接抹成「网页链接」、图片抹成「[图]」，45% 以 ".." 结尾）。只读 tooltip
 * 会让入库帖「正文缺尾巴 + 永久无图 + 无商品链接」，而详情页 `#content` 里
 * 这些全都在（同一批 20 条详情页 100% 有图、35% 有站外商品/领券链接）。
 */
const CJX8_ITEM_CONFIG = {
  item: "li[data-id]",
  title: "a[href^='/post/'] > span",
  link: "a[href^='/post/']",
  desc: "a[href^='/post/']",
  descAttr: "data-tooltip",
  publishedAt: "[data-time]",
  publishedAtAttr: "data-time",
  platformSelector: ".platform",
  skipDead: false,
  minTitleLength: 8,
  limit: 30,
  pages: 3,
  pageDelayMs: 600,
  detail: true,
  detailSelector: "#content",
  // 与 limit 对齐：`out` 已由 knownUrls/knownTitles 过滤，全是本轮新帖，
  // 只有前 12 条抓详情会让第 13 条起继续入库 tooltip 快照（缺图缺链接）。
  // 稳态每轮新帖只有个位数，成本可控；首轮大批量会被 worker 300s 截断，
  // 但截断的条目本轮不入库、下一轮会重新采到，属延迟而非丢失。
  detailLimit: 40,
  detailDelayMs: 500,
};

const REAL_SOURCES = [
  {
    name: "线报酷 · 最新线报",
    type: "html",
    slug: "xianbaoku",
    platform: "",
    interval: 10,
    // 该源是全站最高效的源：实测 70 轮里 58 轮 added 正好等于 limit（98% 命中率），
    // 而首页一页有 101 条 —— limit 12 等于每 10 分钟固定丢弃 80+ 条新内容。
    // pages 2 是为了覆盖翻页后更新的作者，detailLimit 只在「前 40 条」抓详情（有图的才有图）。
    // 该源实测 98% 命中率、一轮 100+ 条，detailLimit 低于 40 会让大部分帖子只留 tooltip 快照。
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 30,
      pages: 2,
      pageDelayMs: 400,
      detailLimit: 40,
      detailDelayMs: 150,
    }),
    url: "https://news.ixbk.net/",
  },
  {
    // 微博线报栏目里混着二十多个博主，靠 data-louzhu 分流到各自频道。
    // 只取列表最前面 16 条时，排在第 17 位以后的作者永远进不来（栏目一天才翻完一页），
    // 所以改成「扫整页 + 每个作者最多 2 条 + 往后翻 5 页」，让更新慢的博主（天涯花花这类）也能采到。
    name: "线报酷 · 微博线报",
    type: "html",
    slug: "weibo-search",
    platform: "",
    interval: 20,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 100,
      pages: 5,
      pageDelayMs: 500,
      maxPerAuthor: 3,
      detailLimit: 40,
      detailDelayMs: 250,
      minTitleLength: 8,
    }),
    url: "https://news.ixbk.net/category-weibo/",
  },
  {
    // 这两位博主的帖子根本没进线报酷的微博栏目（25 页 2500 条都没有），
    // 只能走微博：配了 WEIBO_COOKIE 就按 uid 拉时间线，没配就用访客 Cookie 按昵称搜、只留本人。
    name: "微博博主 · 妖娆本娆",
    type: "weibo",
    slug: "yaorao",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      mode: "author",
      names: "妖娆本娆",
      uids: "6744915183",
      keywords: "妖娆本娆,妖娆本娆 券,妖娆本娆 好价",
      limit: 20,
      searchPages: 3,
      category: "微博线报",
    }),
    url: "https://weibo.com/u/6744915183",
  },
  {
    name: "微博博主 · 白给王酸菜",
    type: "weibo",
    slug: "baigei",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      mode: "author",
      names: "白给王酸菜",
      uids: "2506067504",
      keywords: "白给王酸菜,白给王酸菜 券,白给王酸菜 好价",
      limit: 20,
      searchPages: 3,
      category: "微博线报",
    }),
    url: "https://weibo.com/u/2506067504",
  },
  {
    // 对标站的频道页：妖娆本娆在这里有 10-30 之前的存档（约 50 条/页 × 3 页），
    // 正好补上「微博游客搜索只搜到 1 条」的缺口；白给王酸菜这里则是持续更新的。
    name: "超级线报 · 妖娆本娆",
    type: "html",
    slug: "yaorao",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^妖\\s*",
      authorConst: "妖娆本娆",
      pageUrl: "https://cjx8.com/?cat=17&page={n}",
    }),
    url: "https://cjx8.com/?cat=17",
  },
  {
    // 天涯花花在线报酷只出现在很深的页（一页 100 条、更新慢），对标站这里却是分钟级更新
    name: "超级线报 · 天涯花花",
    type: "html",
    slug: "tianya",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^花\\s*",
      authorConst: "天涯花花",
      pageUrl: "https://cjx8.com/?cat=11&page={n}",
    }),
    url: "https://cjx8.com/?cat=11",
  },
  {
    name: "超级线报 · 白给王酸菜",
    type: "html",
    slug: "baigei",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^菜\\s*",
      authorConst: "白给王酸菜",
      pageUrl: "https://cjx8.com/?cat=20&page={n}",
    }),
    url: "https://cjx8.com/?cat=20",
  },
  // 以下 12 个源补齐对标站其余微博博主频道。这些频道的作者在 routing.ts 的
  // AUTHOR_CHANNEL 里已有映射、频道也已存在，因此新增源后内容会自动落到对应频道。
  // 注意：列表 data-tooltip 只是截断快照（链接变「网页链接」、图片变「[图]」），
  // 正文/图片/商品链接都要靠 CJX8_ITEM_CONFIG 里的 detail 二次抓详情页补齐。
  {
    name: "超级线报 · 佩奇线报",
    type: "html",
    slug: "peiqi",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^佩\\s*",
      authorConst: "佩奇线报",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=4&page={n}",
    }),
    url: "https://cjx8.com/?cat=4",
  },
  {
    name: "超级线报 · 小屁屁找",
    type: "html",
    slug: "pipi",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^屁\\s*",
      authorConst: "小屁屁找",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=5&page={n}",
    }),
    url: "https://cjx8.com/?cat=5",
  },
  {
    name: "超级线报 · 无敌",
    type: "html",
    slug: "wudi",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^敌\\s*",
      authorConst: "无敌",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=7&page={n}",
    }),
    url: "https://cjx8.com/?cat=7",
  },
  {
    name: "超级线报 · 败家少女的日常",
    type: "html",
    slug: "baijia",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^败\\s*",
      authorConst: "败家少女的日常",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=10&page={n}",
    }),
    url: "https://cjx8.com/?cat=10",
  },
  {
    name: "超级线报 · 白菜省钱君",
    type: "html",
    slug: "baicai",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^白\\s*",
      authorConst: "白菜省钱君",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=12&page={n}",
    }),
    url: "https://cjx8.com/?cat=12",
  },
  {
    name: "超级线报 · 好心天天分享",
    type: "html",
    slug: "haoxin",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^心\\s*",
      authorConst: "好心天天分享",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=13&page={n}",
    }),
    url: "https://cjx8.com/?cat=13",
  },
  {
    name: "超级线报 · 披着羊毛的魔鬼",
    type: "html",
    slug: "mogui",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^魔\\s*",
      authorConst: "披着羊毛的魔鬼",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=14&page={n}",
    }),
    url: "https://cjx8.com/?cat=14",
  },
  {
    name: "超级线报 · 线报酱",
    type: "html",
    slug: "jiang",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^酱\\s*",
      authorConst: "线报酱",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=15&page={n}",
    }),
    url: "https://cjx8.com/?cat=15",
  },
  {
    name: "超级线报 · 丐帮羊毛日记",
    type: "html",
    slug: "gaibang",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^丐\\s*",
      authorConst: "丐帮羊毛日记",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=18&page={n}",
    }),
    url: "https://cjx8.com/?cat=18",
  },
  {
    name: "超级线报 · 优惠女孩的日常",
    type: "html",
    slug: "youhui",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^惠\\s*",
      authorConst: "优惠女孩的日常",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=19&page={n}",
    }),
    url: "https://cjx8.com/?cat=19",
  },
  {
    name: "超级线报 · 拼夕夕bot",
    type: "html",
    slug: "xixi",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^夕\\s*",
      authorConst: "拼夕夕bot",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=21&page={n}",
    }),
    url: "https://cjx8.com/?cat=21",
  },
  {
    name: "超级线报 · 光芒呀shine",
    type: "html",
    slug: "guangmang",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...CJX8_ITEM_CONFIG,
      titleStripRegex: "^芒\\s*",
      authorConst: "光芒呀shine",
      limit: 20,
      pages: 2,
      pageUrl: "https://cjx8.com/?cat=22&page={n}",
    }),
    url: "https://cjx8.com/?cat=22",
  },
  {
    name: "线报酷 · 豆瓣买组",
    type: "html",
    slug: "douban-mai",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 8,
      detailDelayMs: 400,
      minTitleLength: 10,
    }),
    url: "https://news.ixbk.net/category-douban-maizu/",
  },
  {
    name: "线报酷 · 豆瓣拼组",
    type: "html",
    slug: "douban-pin",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 8,
      detailDelayMs: 400,
      minTitleLength: 10,
    }),
    url: "https://news.ixbk.net/category-douban-pinzu/",
  },
  {
    // 论坛版块闲聊帖多，必须带价格/优惠信号才入库
    name: "线报酷 · 赚客吧",
    type: "html",
    slug: "zhuanke",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 10,
      detailDelayMs: 400,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-zuankeba/",
  },
  {
    name: "线报酷 · 小嘀咕",
    type: "html",
    slug: "xiaodigu",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 10,
      detailDelayMs: 400,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-xiaodigu/",
  },
  // 线报酷还有 4 个栏目没接：新赚吧 / 值得买 / 酷安 / 好单线报。
  // 与已接入的栏目完全同构（同一套 IXBK_LIST_CONFIG），实测各 105 条/页、均 200。
  {
    name: "线报酷 · 新赚吧",
    type: "html",
    slug: "zhuanke",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-xinzuanba/",
  },
  {
    name: "线报酷 · 值得买",
    type: "html",
    slug: "zhuanke",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-zhidemai/",
  },
  {
    name: "线报酷 · 酷安",
    type: "html",
    slug: "xiaodigu",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-kuan/",
  },
  {
    name: "线报酷 · 好单线报",
    type: "html",
    slug: "baicai",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-haodan/",
  },
  // 线报酷还有一批未接栏目，实测内容质量高（免费赚钱/银行活动/餐饮券/豆瓣发组），
  // 且与已接入栏目同构，属于零改码的纯增量。
  {
    name: "线报酷 · 免费",
    type: "html",
    slug: "baicai",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 10,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
    }),
    url: "https://news.ixbk.net/category-mianfei/",
  },
  {
    name: "线报酷 · 慢慢买",
    type: "html",
    slug: "zhuanke",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-manmanmai/",
  },
  {
    name: "线报酷 · 葫芦侠",
    type: "html",
    slug: "xiaodigu",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-huluxia/",
  },
  {
    name: "线报酷 · 爱Q生活网",
    type: "html",
    slug: "xiaodigu",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-iqnew/",
  },
  {
    name: "线报酷 · 微博超话",
    type: "html",
    slug: "weibo-search",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-weibo-chaohua/",
  },
  {
    name: "线报酷 · 小刀娱乐网",
    type: "html",
    slug: "zhuanke",
    platform: "",
    interval: 45,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 12,
      pages: 2,
      pageDelayMs: 400,
      detailDelayMs: 300,
      minTitleLength: 8,
      requireDeal: true,
    }),
    url: "https://news.ixbk.net/category-xiaodao/",
  },
  {
    name: "线报酷 · 豆瓣发组",
    type: "html",
    slug: "douban-mai",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 10,
      detailDelayMs: 400,
      minTitleLength: 10,
    }),
    url: "https://news.ixbk.net/category-douban-fazu/",
  },
  {
    name: "线报酷 · 豆瓣狗组",
    type: "html",
    slug: "douban-mai",
    platform: "",
    interval: 60,
    config: JSON.stringify({
      ...IXBK_LIST_CONFIG,
      limit: 10,
      detailDelayMs: 400,
      minTitleLength: 10,
    }),
    url: "https://news.ixbk.net/category-douban-gouzu/",
  },
  {
    name: "少数派 · RSS",
    type: "rss",
    slug: "sspai",
    platform: "",
    interval: 60,
    config: JSON.stringify({ limit: 8 }),
    url: "https://sspai.com/feed",
  },
  {
    name: "微博搜索 · 线报",
    type: "weibo",
    slug: "weibo-search",
    platform: "",
    interval: 15,
    config: JSON.stringify({
      mode: "search",
      keyword: "线报",
      limit: 10,
      category: "微博搜索",
      excludeKeywords: "代跑,代肝,超话,接单,兼职,刷单,加V",
    }),
    url: "",
  },
  {
    name: "微博搜索 · 羊毛",
    type: "weibo",
    slug: "weibo-search",
    platform: "",
    interval: 20,
    config: JSON.stringify({
      mode: "search",
      keyword: "羊毛",
      limit: 8,
      category: "微博搜索",
      excludeKeywords: "代跑,代肝,超话,接单,兼职,刷单,加V,招募",
    }),
    url: "",
  },
  {
    name: "微博搜索 · 好价",
    type: "weibo",
    slug: "weibo-search",
    platform: "",
    interval: 25,
    config: JSON.stringify({
      mode: "search",
      keyword: "好价",
      limit: 8,
      category: "微博搜索",
      excludeKeywords: "代跑,代肝,超话,接单,兼职,刷单,加V,招募,拼手气群",
    }),
    url: "",
  },
  {
    // 官方授权 OpenAPI：按分钟拉取，游标持久化在 channels_meta，令牌只从服务端环境变量读取
    name: "超级线报 · 官方接口",
    type: "openapi",
    slug: "xianbaoku",
    platform: "",
    interval: 1,
    config: JSON.stringify({ limit: 50, catchupMax: 20 }),
    url: "https://cjx8.com/openapi/post",
  },
];

function channelId(db: Database, slug: string): number {
  const stmt = db.prepare("SELECT id FROM channels WHERE slug = ?");
  stmt.bind([slug]);
  const id = stmt.step() ? Number(stmt.getAsObject().id) : 0;
  stmt.free();
  return id;
}

function ensureChannel(db: Database, c: ChannelSeed) {
  if (channelId(db, c.slug)) return;
  const max = db.exec("SELECT IFNULL(MAX(sort), 0) FROM channels")[0]?.values?.[0]?.[0] ?? 0;
  db.run(
    `INSERT INTO channels (slug, name, prefix, color, grp, sort, is_active, description)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
    [c.slug, c.name, c.prefix, c.color, c.grp, Number(max) + 1, c.description]
  );
}

function sourceExists(db: Database, name: string): boolean {
  const stmt = db.prepare("SELECT 1 FROM sources WHERE name = ?");
  stmt.bind([name]);
  const found = stmt.step();
  stmt.free();
  return found;
}

function ensureSource(
  db: Database,
  s: {
    name: string;
    type: string;
    slug: string;
    platform: string;
    interval: number;
    config: string;
    url?: string;
    active: boolean;
  }
) {
  if (sourceExists(db, s.name)) return;
  const cid = channelId(db, s.slug);
  if (!cid) return;
  db.run(
    `INSERT INTO sources (name, type, channel_id, url, config, platform, interval_min, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [s.name, s.type, cid, s.url ?? "", s.config, s.platform, s.interval, s.active ? 1 : 0]
  );
}

function ensureColumn(db: Database, table: string, column: string, ddl: string) {
  const cols = db.exec(`PRAGMA table_info(${table})`)[0]?.values?.map((r) => String(r[1])) ?? [];
  if (!cols.includes(column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export function ensureDefaults(db: Database) {
  // 失效链接检测字段（老库自动升级）
  ensureColumn(db, "post_links", "is_broken", "is_broken INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "post_links", "checked_at", "checked_at TEXT NOT NULL DEFAULT ''");
  // 联盟转链来源：空串=采集原链，jd/pdd/tb=我们生成的推广链接
  ensureColumn(db, "post_links", "provider", "provider TEXT NOT NULL DEFAULT ''");
  // 配图（老库自动升级）
  ensureColumn(db, "posts", "image", "image TEXT NOT NULL DEFAULT ''");
  // 来源站作者（老库自动升级；空串表示未采集到）
  ensureColumn(db, "posts", "author", "author TEXT NOT NULL DEFAULT ''");

  EXTRA_CHANNELS.forEach((c) => ensureChannel(db, c));

  // 演示源已下线：只保留真实采集源，历史演示内容与演示源在这里一次性清掉
  purgeDemoOnce(db);

  REAL_SOURCES.forEach((s) => {
    ensureSource(db, { ...s, active: true });
    // 内置源的选择器随版本演进，启动时同步为规范配置（管理员自建源不受影响）
    db.run(`UPDATE sources SET config = ? WHERE name = ?`, [s.config, s.name]);
  });

  // 历史内容归位：早期只有「栏目名」没有「作者」概念，聚合站的各栏目内容都堆在了线报酷频道，
  // 按来源 URL 的路径前缀回填到对应频道（只改 channel_id，不动标题/正文）。
  //
  // ⚠️ 必须限定「当前还在线报酷频道」：作者路由（routing.ts）会把同栏目不同博主分到各自频道，
  // 若无条件按 URL 前缀刷一遍，每次重启都会把博主频道里的帖子拽回「微博搜索」，频道又变空。
  const legacyChannel = channelId(db, "xianbaoku");
  const backfill: Array<[string, string]> = [
    ["%/douban-maizu/%", "douban-mai"],
    ["%/douban-pinzu/%", "douban-pin"],
    ["%/zuankeba/%", "zhuanke"],
    ["%/xinzuanba/%", "zhuanke"],
    ["%/zhidemai/%", "zhuanke"],
    ["%/xiaodigu/%", "xiaodigu"],
    ["%/kuan/%", "xiaodigu"],
    ["%/haodan/%", "baicai"],
    ["%/weibo/%", "weibo-search"],
  ];
  if (legacyChannel) {
    for (const [pattern, slug] of backfill) {
      const cid = channelId(db, slug);
      if (!cid || cid === legacyChannel) continue;
      db.run(`UPDATE posts SET channel_id = ? WHERE source_url LIKE ? AND channel_id = ?`, [
        cid,
        pattern,
        legacyChannel,
      ]);
    }
  }

  // 品牌改名：历史手发线报的来源名同步
  db.run(`UPDATE posts SET source_name = '线报局' WHERE source_name IN ('自嗨线报', '辞盈线报')`);

  // 早期用「红包」关键词抓到的抽奖/助力内容噪音太大：源下线，内容转草稿
  db.run(`DELETE FROM sources WHERE name = '微博搜索 · 红包'`);
  db.run(`UPDATE posts SET status = 'draft' WHERE source_name = '微博搜索 · 红包'`);

  // 微博搜索的条目按当前规则复检：有价格/优惠信号的发布，没有的转草稿（幂等）
  const strongDeal =
    /([¥￥]\s*\d+|\d+(?:\.\d+)?\s*元|券|折|立减|满\s*\d+|到手|补贴|津贴|秒杀|特价|直降|清仓|免单|口令|密令|红包|优惠|免配送费|半价|便宜|拍\s*\d+\s*件)/;
  const junk = /(\/\/@|抽奖|抽中|抽到|好运来袭|洗洗眼|复活|助力|接龙|互粉|帮我|蹲|我猜对)/;
  const weiboRows =
    db.exec("SELECT id, title FROM posts WHERE source_name LIKE '微博搜索%'")[0]?.values ?? [];
  for (const row of weiboRows) {
    const id = Number(row[0]);
    const title = String(row[1] ?? "");
    const keep =
      strongDeal.test(title) && !junk.test(title) && title.replace(/\s+/g, "").length >= 12;
    db.run("UPDATE posts SET status = ? WHERE id = ?", [keep ? "published" : "draft", id]);
  }

  // 旧版正文兜底把整页模板（面包屑/举报/版权声明/评论区/内联脚本）抓进了 content：清洗一遍（幂等）
  const dirtyRows =
    db.exec(
      `SELECT id, content FROM posts
       WHERE content LIKE '%版权说明%' OR content LIKE '%window.xbCmt%'
          OR content LIKE '%首页/%文章%' OR content LIKE '%(function()%'`
    )[0]?.values ?? [];
  for (const row of dirtyRows) {
    const id = Number(row[0]);
    const raw = String(row[1] ?? "");
    if (!looksPolluted(raw)) continue;
    const cleaned = cleanDetailText(raw);
    if (cleaned && cleaned !== raw) {
      db.run("UPDATE posts SET content = ? WHERE id = ?", [cleaned, id]);
    }
  }

  // 论坛栏目（赚客吧/小嘀咕）初版把闲聊帖也收了：无价格/优惠信号或过短的转草稿（幂等）
  const forumRows =
    db.exec(
      "SELECT id, title FROM posts WHERE source_name IN ('线报酷 · 赚客吧', '线报酷 · 小嘀咕')"
    )[0]?.values ?? [];
  for (const row of forumRows) {
    const id = Number(row[0]);
    const title = String(row[1] ?? "");
    const keep = strongDeal.test(title) && title.replace(/\s+/g, "").length >= 8;
    db.run("UPDATE posts SET status = ? WHERE id = ?", [keep ? "published" : "draft", id]);
  }

  // 清理早期版本遗留的「示例源」（从未运行过才删，避免误删有人配过的）
  db.run(
    `DELETE FROM sources
     WHERE total_runs = 0 AND name IN ('RSS 示例 · 少数派', 'HTML 示例 · 什么值得买')`
  );

  const adCount = Number(db.exec("SELECT COUNT(*) FROM ad_slots")[0]?.values?.[0]?.[0] ?? 0);
  if (!adCount) {
    db.run(
      `INSERT INTO ad_slots (title, description, url, position, start_at, end_at, is_active)
       VALUES (?, ?, ?, 8, ?, ?, 1)`,
      [
        "京东超级红包 · 每日可领三次",
        "推广位：活动由京东联盟提供，价格与规则以活动页为准。",
        "https://www.jd.com",
        stampMinutesAgo(60 * 24),
        stamp(new Date(Date.now() + 1000 * 60 * 60 * 24 * 30)),
      ]
    );
  }
}
