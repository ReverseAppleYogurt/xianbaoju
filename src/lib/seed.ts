import type { Database } from "sql.js";
import { stamp, stampMinutesAgo } from "./format";

type SeedChannel = {
  slug: string;
  name: string;
  prefix: string;
  color: string;
  grp: string;
  description: string;
};

const CHANNELS: SeedChannel[] = [
  {
    slug: "zhuanke",
    name: "赚客吧",
    prefix: "赚",
    color: "#ff530b",
    grp: "精选频道",
    description: "老牌赚客聚集地，偏任务、返现、银行活动。",
  },
  {
    slug: "peiqi",
    name: "佩奇线报",
    prefix: "奇",
    color: "#1e88e5",
    grp: "精选频道",
    description: "综合线报，红包活动与整点口令更新快。",
  },
  {
    slug: "yaya",
    name: "蘑菇小牙牙",
    prefix: "牙",
    color: "#f57f17",
    grp: "精选频道",
    description: "日用好价为主，标价与凑单思路写得细。",
  },
  {
    slug: "pipi",
    name: "小屁屁找",
    prefix: "屁",
    color: "#7b1fa2",
    grp: "精选频道",
    description: "生鲜水果与拼多多百亿补贴高频。",
  },
  {
    slug: "douban-mai",
    name: "豆瓣买组",
    prefix: "买",
    color: "#00ae1b",
    grp: "豆瓣小组",
    description: "买组作业，讲究券的叠加顺序。",
  },
  {
    slug: "douban-pin",
    name: "豆瓣拼组",
    prefix: "拼",
    color: "#2e7d32",
    grp: "豆瓣小组",
    description: "拼单与拼组专线，适合凑单人群。",
  },
  {
    slug: "haoxin",
    name: "好心天天分享",
    prefix: "好",
    color: "#c38743",
    grp: "微博线报",
    description: "微博博主线报，活动类偏多。",
  },
  {
    slug: "baijia",
    name: "败家少女的日常",
    prefix: "败",
    color: "#e91e63",
    grp: "微博线报",
    description: "美妆服饰好价，注重实付价。",
  },
  {
    slug: "gaibang",
    name: "丐帮羊毛日记",
    prefix: "丐",
    color: "#ca6924",
    grp: "微博线报",
    description: "白嫖与小额红包，讲究零门槛。",
  },
  {
    slug: "baicai",
    name: "白菜省钱君",
    prefix: "菜",
    color: "#43a047",
    grp: "微博线报",
    description: "民生刚需，纸品粮油为主。",
  },
  {
    slug: "mogui",
    name: "披着羊毛的魔鬼",
    prefix: "鬼",
    color: "#5e35b1",
    grp: "微博线报",
    description: "大额券与国补，适合家电数码。",
  },
  {
    slug: "jiang",
    name: "线报酱",
    prefix: "酱",
    color: "#00897b",
    grp: "微博线报",
    description: "红包与签到类，日常可做。",
  },
  {
    slug: "xixi",
    name: "拼夕夕bot",
    prefix: "夕",
    color: "#fb8c00",
    grp: "微博线报",
    description: "拼多多机器人线报，价格波动快。",
  },
  {
    slug: "xiaodigu",
    name: "小嘀咕",
    prefix: "咕",
    color: "#607d8b",
    grp: "其他线报",
    description: "杂项线报与会员权益。",
  },
];

const TARGET: Record<string, string> = {
  京东: "https://www.jd.com",
  淘宝: "https://www.taobao.com",
  拼多多: "https://www.pinduoduo.com",
  工行: "https://www.icbc.com.cn",
  美团: "https://www.meituan.com",
  饿了么: "https://www.ele.me",
  抖音: "https://www.douyin.com",
  唯品会: "https://www.vip.com",
};

type SeedPost = {
  slug: string;
  title: string;
  platform: string;
  price?: number;
  minutes: number;
  hot: number;
  detail?: string;
};

const POSTS: SeedPost[] = [
  {
    slug: "jiang",
    title: "京东超级红包今日开领 每日三次 最高1111元",
    platform: "京东",
    minutes: 1,
    hot: 0,
  },
  {
    slug: "gaibang",
    title: "京东扭蛋0.1抽红包 天天奶茶1.68元 外卖30-15券",
    platform: "京东",
    minutes: 3,
    hot: 0,
  },
  {
    slug: "douban-mai",
    title: "mac散粉100出头 PLUS叠480-60与500-50券",
    platform: "淘宝",
    price: 100,
    minutes: 5,
    hot: 3,
    detail:
      "步骤有点绕，按顺序来：\n1）PLUS 先领 480-60 券；\n2）再领 500-50 券，两券可叠；\n3）散粉选 1 件装，实付 100 出头。\n券量不多，领不到就换号试试。",
  },
  {
    slug: "peiqi",
    title: "心动礼遇季 16位明星8轮红包雨 13-20点整点口令",
    platform: "淘宝",
    minutes: 6,
    hot: 0,
    detail:
      "每个整点一轮口令，共 8 轮。\n入口：淘宝搜「心动礼遇季」。\n口令在明星微博主页置顶，准点刷新。",
  },
  {
    slug: "yaya",
    title: "Rebuild诺必达抗敏护龈牙膏20g 单件11.9元 15点领京红",
    platform: "京东",
    price: 11.9,
    minutes: 8,
    hot: 6,
  },
  {
    slug: "baicai",
    title: "德佑手口湿巾10抽×10包 8.9元领券",
    platform: "京东",
    price: 8.9,
    minutes: 12,
    hot: 2,
  },
  {
    slug: "pipi",
    title: "钦蜜9号黄金百香果3斤10.9 新鲜油桃4.5斤15.9",
    platform: "拼多多",
    price: 10.9,
    minutes: 10,
    hot: 5,
  },
  {
    slug: "xixi",
    title: "水之蔻生姜洗发水任选3件46.4元",
    platform: "拼多多",
    price: 46.4,
    minutes: 14,
    hot: 2,
  },
  {
    slug: "haoxin",
    title: "京东猜价格赢京豆：荣耀679-831 阿迪90-112 罗技163-201",
    platform: "京东",
    minutes: 18,
    hot: 4,
  },
  {
    slug: "yaya",
    title: "徐福记减糖凤梨酥184g 0元购 淘宝秒杀5折红包",
    platform: "淘宝",
    price: 0,
    minutes: 20,
    hot: 10,
    detail: "秒杀频道进入，领 5 折红包后下单价 0 元。\n部分地区无货，建议多刷两次库存。",
  },
  {
    slug: "baijia",
    title: "斯凯奇奶茶熊运动鞋 弹53.97礼金 叠88vip九折",
    platform: "淘宝",
    price: 200,
    minutes: 22,
    hot: 9,
  },
  {
    slug: "mogui",
    title: "家电家居150-75膨胀券 小熊电火锅国补后31.46元",
    platform: "京东",
    price: 31.46,
    minutes: 26,
    hot: 7,
  },
  {
    slug: "xiaodigu",
    title: "淘宝福袋 炊大皇不粘锅奶锅16cm 88vip仅32.7元",
    platform: "淘宝",
    price: 32.7,
    minutes: 30,
    hot: 2,
  },
  {
    slug: "douban-pin",
    title: "维达蓝色经典有芯卷纸20卷 国补后22.99",
    platform: "淘宝",
    price: 22.99,
    minutes: 33,
    hot: 3,
  },
  {
    slug: "douban-mai",
    title: "纯甄甜橙果粒酸奶100g×20袋 拍2件15.05",
    platform: "京东",
    price: 15.05,
    minutes: 35,
    hot: 4,
  },
  {
    slug: "zhuanke",
    title: "昨天买平安保险没出礼包的进来",
    platform: "工行",
    minutes: 37,
    hot: 1,
    detail: "去平安好生活 App 看权益中心。\n如果隐藏了，在 App 右上角三个点里找「我的礼包」。",
  },
  {
    slug: "yaya",
    title: "洁柔抽纸30包 拍2件29.9 折0.49每包",
    platform: "拼多多",
    price: 29.9,
    minutes: 40,
    hot: 8,
  },
  {
    slug: "gaibang",
    title: "工行任务进度自测 未进或未受邀的看这里",
    platform: "工行",
    minutes: 45,
    hot: 6,
  },
  {
    slug: "peiqi",
    title: "美团神券节 25-12外卖券 每天10点开抢",
    platform: "美团",
    minutes: 48,
    hot: 5,
  },
  {
    slug: "mogui",
    title: "雪中飞羽绒服 叠300-50 到手199",
    platform: "淘宝",
    price: 199,
    minutes: 52,
    hot: 11,
  },
  {
    slug: "haoxin",
    title: "柚子5斤12.8 爱媛果冻橙5斤19.9 现货直发",
    platform: "拼多多",
    price: 12.8,
    minutes: 56,
    hot: 3,
  },
  {
    slug: "baicai",
    title: "金龙鱼大米5kg 34.9 需领169-30券",
    platform: "京东",
    price: 34.9,
    minutes: 60,
    hot: 4,
  },
  {
    slug: "baijia",
    title: "兰蔻小黑瓶100ml 到手699 叠美妆券",
    platform: "京东",
    price: 699,
    minutes: 66,
    hot: 12,
  },
  {
    slug: "pipi",
    title: "蕉内凉皮3系防晒衣59.1 领129-50券",
    platform: "淘宝",
    price: 59.1,
    minutes: 70,
    hot: 7,
  },
  {
    slug: "jiang",
    title: "名创优品内裤5条14.9 芬腾家居服39",
    platform: "拼多多",
    price: 14.9,
    minutes: 75,
    hot: 2,
  },
  {
    slug: "xixi",
    title: "小熊电煮锅39.9 叠家电券到手29.9",
    platform: "京东",
    price: 39.9,
    minutes: 80,
    hot: 3,
  },
  {
    slug: "xiaodigu",
    title: "京东PLUS年卡69元 送30元无门槛红包",
    platform: "京东",
    price: 69,
    minutes: 88,
    hot: 15,
    detail:
      "入口在京东 App 我的-PLUS会员。\n69 元档含 30 元无门槛红包，等于 39 元开一年，老用户看有没有挽留价。",
  },
  {
    slug: "zhuanke",
    title: "淘宝省钱卡3.9元开 得30元红包",
    platform: "淘宝",
    price: 3.9,
    minutes: 95,
    hot: 5,
  },
  {
    slug: "yaya",
    title: "饿了么周三会员日 20-10 可叠店铺券",
    platform: "饿了么",
    minutes: 100,
    hot: 6,
  },
  {
    slug: "douban-mai",
    title: "唯品会大牌日 斯凯奇老爹鞋199",
    platform: "唯品会",
    price: 199,
    minutes: 110,
    hot: 2,
  },
  {
    slug: "douban-pin",
    title: "百亿补贴 iPhone 17 到手5299 需整点抢",
    platform: "拼多多",
    price: 5299,
    minutes: 120,
    hot: 18,
  },
  {
    slug: "haoxin",
    title: "抖音商城超值购 抽纸6包9.9",
    platform: "抖音",
    price: 9.9,
    minutes: 130,
    hot: 1,
  },
  {
    slug: "mogui",
    title: "京东家电以旧换新 国补20% 单件上限2000",
    platform: "京东",
    minutes: 140,
    hot: 14,
    detail: "国补按品类走，家电 20%，单件上限 2000。\n以旧换新可选上门回收，旧机不限品牌。",
  },
  {
    slug: "peiqi",
    title: "天猫超市满199-35 叠加品类券更低",
    platform: "淘宝",
    minutes: 150,
    hot: 3,
  },
  {
    slug: "baicai",
    title: "东北大米10斤24.9 产地直发",
    platform: "拼多多",
    price: 24.9,
    minutes: 160,
    hot: 2,
  },
  { slug: "gaibang", title: "美团酒店5折起 周末不加价", platform: "美团", minutes: 180, hot: 4 },
  {
    slug: "pipi",
    title: "京东京造抽纸24包29.9 折1.24每包",
    platform: "京东",
    price: 29.9,
    minutes: 200,
    hot: 1,
  },
  {
    slug: "baijia",
    title: "优衣库摇粒绒99 叠券到手79",
    platform: "淘宝",
    price: 99,
    minutes: 220,
    hot: 6,
  },
  {
    slug: "xixi",
    title: "砂糖橘10斤19.9 坏果包赔",
    platform: "拼多多",
    price: 19.9,
    minutes: 240,
    hot: 3,
  },
  {
    slug: "jiang",
    title: "工行信用卡消费满100返20 报名入口",
    platform: "工行",
    minutes: 300,
    hot: 9,
  },
  { slug: "xiaodigu", title: "淘宝签到连续7天得5元红包", platform: "淘宝", minutes: 360, hot: 2 },
  {
    slug: "zhuanke",
    title: "京东试用每日0点更新 免费申请",
    platform: "京东",
    minutes: 420,
    hot: 4,
  },
];

const DETAIL_TEMPLATE = (p: SeedPost) =>
  `【${p.platform}线报】${p.title}\n\n` +
  `领取方式：打开下方链接，按页面提示领券后再下单。\n` +
  `价格说明：实付价随账号、地区、会员等级浮动，下单前请核对。\n` +
  `注意事项：券有数量限制，领不到可以隔几分钟再试；部分活动仅限新用户。`;

const COMMENT_POOL = [
  "已上车，实付和标题一致。",
  "券没了，蹲一个补券。",
  "地区无货，换号有。",
  "叠了省钱卡更便宜，感谢。",
  "这个价可以，刚需直接买。",
  "入口在哪？搜关键词没找到。",
  "昨晚买的，今天降价了能价保。",
  "实测新号才有，老号看不到。",
];

function lastId(db: Database): number {
  return Number(db.exec("SELECT last_insert_rowid() AS id")[0].values[0][0]);
}

export function seedDatabase(db: Database) {
  // channels
  CHANNELS.forEach((c, i) => {
    db.run(
      `INSERT INTO channels (slug, name, prefix, color, grp, sort, is_active, description)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      [c.slug, c.name, c.prefix, c.color, c.grp, i, c.description]
    );
  });

  const idRows = db.exec("SELECT id, slug FROM channels")[0].values;
  const channelId: Record<string, number> = {};
  for (const row of idRows) channelId[String(row[1])] = Number(row[0]);
  const channelName: Record<string, string> = {};
  for (const c of CHANNELS) channelName[c.slug] = c.name;

  POSTS.forEach((p, i) => {
    const publishedAt = stampMinutesAgo(p.minutes);
    const content = p.detail ?? DETAIL_TEMPLATE(p);
    db.run(
      `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, price,
        status, is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?, 0, ?, ?, ?, ?, ?)`,
      [
        channelId[p.slug],
        p.title,
        content,
        channelName[p.slug],
        "",
        p.platform,
        p.price ?? null,
        i === 15 ? 1 : 0,
        p.hot,
        120 + ((i * 37) % 480),
        publishedAt,
        `seed-${p.slug}-${i}`,
        publishedAt,
      ]
    );

    const postId = lastId(db);
    const target = TARGET[p.platform] ?? "https://www.jd.com";
    db.run(
      `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks)
       VALUES (?, ?, ?, ?, 0)`,
      [postId, target, target, `${p.platform}直达链接`]
    );
    const linkId = lastId(db);

    // 评论：热度高的帖子带 1-3 条
    const commentCount = p.hot >= 12 ? 3 : p.hot >= 6 ? 2 : p.hot >= 3 ? 1 : 0;
    for (let c = 0; c < commentCount; c++) {
      const idx = (i + c * 3) % COMMENT_POOL.length;
      db.run(
        `INSERT INTO comments (post_id, author, content, status, created_at)
         VALUES (?, ?, ?, 'published', ?)`,
        [
          postId,
          ["@小羊毛", "@省钱日记", "@路人甲"][c % 3],
          COMMENT_POOL[idx],
          stampMinutesAgo(Math.max(1, p.minutes - c * 2)),
        ]
      );
    }

    // 点击：用于 1h/3h/6h 排行
    const clicks = (p.hot * 3 + ((i * 11) % 17)) % 40;
    for (let k = 0; k < clicks; k++) {
      const minutesAgo = 2 + ((i * 13 + k * 17) % 350);
      db.run(
        `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 1)`,
        [postId, linkId, stampMinutesAgo(minutesAgo)]
      );
    }
    db.run(`UPDATE post_links SET clicks = ?, clicks_clean = ? WHERE id = ?`, [
      clicks,
      clicks,
      linkId,
    ]);
  });

  // 活动位
  const acts = [
    {
      key: "jd-red",
      title: "京东超级红包 每日三次",
      platform: "京东",
      url: "https://www.jd.com",
      color: "#e31d17",
    },
    {
      key: "tb-red",
      title: "淘宝超级红包 最高1111",
      platform: "淘宝",
      url: "https://www.taobao.com",
      color: "#ff4f00",
    },
    {
      key: "pdd-baoyi",
      title: "百亿补贴 整点加补",
      platform: "拼多多",
      url: "https://www.pinduoduo.com",
      color: "#e02e24",
    },
  ];
  acts.forEach((a) => {
    db.run(
      `INSERT INTO activities (key, title, platform, url, color, start_at, end_at, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        a.key,
        a.title,
        a.platform,
        a.url,
        a.color,
        stampMinutesAgo(60 * 24 * 3),
        stamp(new Date(Date.now() + 1000 * 60 * 60 * 24 * 20)),
      ]
    );
  });
}
