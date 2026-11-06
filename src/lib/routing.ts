/**
 * 条目 → 频道 的路由规则（纯函数，便于单测）
 *
 * 聚合站的一个栏目里往往混着多个作者：线报酷的「微博线报」分类页同时挂着十几个博主。
 * 所以优先按作者（列表项的 data-louzhu / 微博 user.screen_name）分流，
 * 作者不认识时再看栏目，最后才落回源自身的默认频道。
 */

/** 来源站栏目 → 本站频道 */
export const CATEGORY_CHANNEL: Record<string, string> = {
  豆瓣买组: "douban-mai",
  豆瓣拼组: "douban-pin",
  拼组: "douban-pin",
  "豆瓣线报-买组": "douban-mai",
  "豆瓣线报-拼组": "douban-pin",
  赚客吧: "zhuanke",
  赚客: "zhuanke",
  新赚吧: "zhuanke",
  好单线报: "baicai",
  微博超话: "weibo-search",
  微博线报: "weibo-search",
  微博搜索: "weibo-search",
  酷安: "xiaodigu",
  小嘀咕: "xiaodigu",
  什么值得买: "zhuanke",
  值得买: "zhuanke",
  小红书: "pipi",
  贴吧: "xiaodigu",
};

/** 发布者（博主/楼主）→ 频道；键是来源站上的作者名，别名为常见写法 */
export const AUTHOR_CHANNEL: Record<string, string> = {
  蘑菇小牙牙: "yaya",
  佩奇线报: "peiqi",
  线报酱: "jiang",
  拼夕夕bot: "xixi",
  拼夕夕零食bot: "xixi",
  败家少女的日常: "baijia",
  披着羊毛的魔鬼: "mogui",
  小屁屁找: "pipi",
  丐帮羊毛日记: "gaibang",
  小嘀咕: "xiaodigu",
  好心天天分享: "haoxin",
  白菜省钱君: "baicai",
  无敌: "wudi",
  优惠女孩的日常: "youhui",
  天涯花花: "tianya",
  天涯花花的百宝袋: "tianya",
  妖娆本娆: "yaorao",
  白给王酸菜: "baigei",
  光芒呀shine: "guangmang",
  辛德瑞拉小卖部: "xindruila",
  羊毛快跑: "maokuai",
};

/** 作者优先、其次栏目；都不认识返回 undefined（由调用方回落到源默认频道） */
export function pickChannelSlug(category?: string, author?: string): string | undefined {
  const byAuthor = author ? AUTHOR_CHANNEL[author.trim()] : undefined;
  if (byAuthor) return byAuthor;
  const byCategory = category ? CATEGORY_CHANNEL[category.trim()] : undefined;
  return byCategory;
}
