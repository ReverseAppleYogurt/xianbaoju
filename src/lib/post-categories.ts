/**
 * 线报品类筛选（食品 / 母婴 / 家电 …）的关键词映射。
 *
 * 为什么用关键词而不是新字段：
 * - posts 表现有 1.2w+ 行且持续采集，加 category 列要迁移 + 回填 + 采集侧打标，
 *   一处漏标就出现「筛不出来」的假实现；关键词匹配对历史数据立刻生效。
 * - 品类本身是粗分类，允许一帖命中多类；SQL 里用 OR LIKE 参数化，不拼裸字符串。
 * - 纯函数 + 白名单常量，可被 node:test 直接断言，也便于将来平滑迁移到真字段。
 *
 * 关键词只匹配标题 / 正文 / 平台（与搜索同口径），不含 URL，避免误伤。
 */

export const POST_CATEGORIES = [
  {
    key: "food",
    label: "食品生鲜",
    keywords: [
      "零食",
      "坚果",
      "乳",
      "奶",
      "咖啡",
      "茶",
      "饮料",
      "米面",
      "粮油",
      "速食",
      "泡面",
      "饼干",
      "水果",
      "生鲜",
      "鸡蛋",
      "牛肉",
      "火锅",
      "螺蛳粉",
    ],
  },
  {
    key: "baby",
    label: "母婴育儿",
    keywords: [
      "奶粉",
      "纸尿裤",
      "尿不湿",
      "辅食",
      "婴儿",
      "宝宝",
      "母婴",
      "奶瓶",
      "湿巾",
      "童装",
      "玩具",
      "孕妇",
    ],
  },
  {
    key: "appliance",
    label: "家用电器",
    keywords: [
      "空调",
      "冰箱",
      "洗衣机",
      "电视",
      "热水器",
      "电饭煲",
      "微波炉",
      "电磁炉",
      "洗碗机",
      "扫地机",
      "吸尘器",
      "空气净化",
      "电风扇",
      "加湿器",
      "破壁机",
      "烤箱",
      "家电",
    ],
  },
  {
    key: "digital",
    label: "数码电子",
    keywords: [
      "手机",
      "耳机",
      "平板",
      "笔记本",
      "显卡",
      "硬盘",
      "键盘",
      "鼠标",
      "充电器",
      "充电宝",
      "相机",
      "显示器",
      "固态硬盘",
      "内存条",
      "数码",
    ],
  },
  {
    key: "home",
    label: "家居日用",
    keywords: [
      "纸巾",
      "抽纸",
      "洗衣液",
      "洗发水",
      "牙膏",
      "毛巾",
      "收纳",
      "床品",
      "家清",
      "清洁",
      "卫生纸",
    ],
  },
  {
    key: "beauty",
    label: "美妆个护",
    keywords: ["口红", "面膜", "粉底", "护肤", "精华", "香水", "洗面奶", "美妆"],
  },
] as const;

export type CategoryKey = (typeof POST_CATEGORIES)[number]["key"];

/** 6 个品类落地页的独立 SEO 文案（纯数据，键集合与 POST_CATEGORIES 一致） */
export const CATEGORY_SEO: Record<CategoryKey, { title: string; description: string }> = {
  food: {
    title: "食品生鲜好价线报 - 零食水果生鲜优惠券实时更新",
    description:
      "线报局食品生鲜频道：实时汇总零食、坚果、咖啡、乳品、水果、生鲜与米面粮油的好价、红包和优惠券线报，持续更新。",
  },
  baby: {
    title: "母婴育儿好价线报 - 奶粉纸尿裤辅食优惠实时更新",
    description:
      "线报局母婴育儿频道：实时汇总奶粉、纸尿裤、辅食、奶瓶、童装与孕妇用品的好价和优惠券线报，按热度整理。",
  },
  appliance: {
    title: "家用电器好价线报 - 空调冰箱洗衣机优惠实时更新",
    description:
      "线报局家用电器频道：实时汇总空调、冰箱、洗衣机、电视、热水器、电饭煲与扫地机的好价和优惠券线报，持续更新。",
  },
  digital: {
    title: "数码电子好价线报 - 手机耳机显卡优惠实时更新",
    description:
      "线报局数码电子频道：实时汇总手机、耳机、平板、笔记本、显卡、固态硬盘与充电宝的好价和优惠券线报，按热度整理。",
  },
  home: {
    title: "家居日用好价线报 - 纸巾洗衣液家清优惠实时更新",
    description:
      "线报局家居日用频道：实时汇总纸巾、洗衣液、洗发水、牙膏、毛巾与收纳床品的好价和优惠券线报，持续更新。",
  },
  beauty: {
    title: "美妆个护好价线报 - 口红面膜护肤优惠实时更新",
    description:
      "线报局美妆个护频道：实时汇总口红、面膜、粉底、护肤精华、香水与洗面奶的好价和优惠券线报，按热度整理。",
  },
};

const CATEGORY_KEYS = new Set<string>(POST_CATEGORIES.map((c) => c.key));

/** URL 参数白名单：非法值一律当作「不筛选」，避免拼进 SQL。 */
export function normalizeCategory(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  return CATEGORY_KEYS.has(value) ? value : "";
}

/** 取某品类的关键词（返回拷贝，调用方改不到常量表）。 */
export function categoryKeywords(key: string): string[] {
  const found = POST_CATEGORIES.find((c) => c.key === key);
  return found ? [...found.keywords] : [];
}
