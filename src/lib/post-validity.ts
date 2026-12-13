/**
 * 帖文失效评分（纯函数，**单一来源**）。
 *
 * 为什么单独抽出来：列表过滤阈值、每日评分脚本、采集侧「源站标记失效」三处必须用同一套
 * 权重，否则会出现「脚本算 50 隐藏、列表用 60」「脚本重算把 source_dead 冲掉」这类漂移。
 *
 * 权重（保守，故意留误判空间）：
 *   source_dead   源站自己在列表里标了失效         +60（最强信号，直接过阈值）
 *   expired       expires_at 已过且 confidence=2   +50
 *   comment_dead  评论含失效词：1 条 +20 / 2 条 +35 / ≥3 条 +50
 *   jd_unconverted 含京东短链但无我方 jd 转链     +50（仅对「已过观察期」的帖子计分）
 *   stale         发布已超过 staleCutoff           +20
 *   no_image      无图且无图集                     +5
 *
 * 站点墙钟字符串（YYYY-MM-DD HH:mm）可直接按字典序比较，不做时区换算。
 */

/** 达到即不进入列表/搜索/热榜/增量/推荐；详情页仍可访问。脚本与列表共用此常量。 */
export const INVALID_HIDE_SCORE = 50;

/**
 * 「含京东短链但转不出我方推广链」的隐藏权重（等于阈值，单独即可隐藏）。
 *
 * 只应在「帖子发布已超过观察期」时由脚本置位：入库时异步转链，刚采集的帖子本就
 * 暂时没有 jd provider，若立即计分会误伤新帖。观察期与判定都在 score-post-validity 脚本，
 * 纯函数只接收布尔，保持单一来源、可测试。该信号可逆：日后回填出 jd provider 后重算即解除。
 */
export const JD_UNCONVERTED_WEIGHT = 50;

/** 判定「评论说东西没了」的词表：只收明确失效说法，不收「过期自动退」这类规则描述。 */
export const DEAD_WORDS = [
  "没了",
  "没有了",
  "黄了",
  "无货",
  "失效",
  "领完",
  "下架",
  "凉了",
  "售罄",
  "售完",
] as const;

export type ValidityInput = {
  /** 解析出的截止时间（站点墙钟，空串=未识别） */
  expiresAt: string;
  /** 0 无 / 1 low / 2 high */
  expiryConfidence: number;
  /** 发布时间（站点墙钟） */
  publishedAt: string;
  /** 是否有首图或图集 */
  hasImage: boolean;
  /** 评论里含失效词的条数 */
  commentDeadCount: number;
  /** 正文含京东短链但无我方 jd provider 转链（仅当已过观察期时由脚本置 true） */
  jdUnconverted?: boolean;
  /** 源站在列表页把该条目标成失效（dead class） */
  sourceDead?: boolean;
  /** 上一次的评分依据；用于保留采集侧写入的 source_dead（重算时不被冲掉） */
  previousReason?: string;
};

export type ValidityResult = { score: number; reason: string };

function add(why: string[], score: number, tag: string): number {
  why.push(tag);
  return score;
}

/**
 * @param input 信号
 * @param nowStamp 当前时刻（站点墙钟 YYYY-MM-DD HH:mm:ss）
 * @param staleCutoff 早于此时刻视为 stale（通常 now-90d）
 */
export function scoreValidity(
  input: ValidityInput,
  nowStamp: string,
  staleCutoff: string
): ValidityResult {
  let score = 0;
  const why: string[] = [];

  // 源站自己标失效：比任何文本推断都可靠，且必须在重算时保留
  const prev = String(input.previousReason ?? "");
  const sourceDead = input.sourceDead === true || prev.includes("source_dead");
  if (sourceDead) score = add(why, Math.max(score, 60), "source_dead");

  if (input.expiryConfidence === 2 && input.expiresAt && input.expiresAt <= nowStamp) {
    score += 50;
    why.push("expired");
  }

  const n = input.commentDeadCount;
  if (n >= 3) {
    score += 50;
    why.push(`comment_dead:${n}`);
  } else if (n === 2) {
    score += 35;
    why.push("comment_dead:2");
  } else if (n === 1) {
    score += 20;
    why.push("comment_dead:1");
  }

  // 含京东短链但转不出我方推广链：脚本只在「发布已过观察期」时置 true，
  // 避免误伤刚采集、尚未来得及异步转链的新帖。可逆：日后回填出 jd provider 即自动解除。
  if (input.jdUnconverted === true) {
    score += JD_UNCONVERTED_WEIGHT;
    why.push("jd_unconverted");
  }

  if (input.publishedAt && staleCutoff && input.publishedAt < staleCutoff) {
    score += 20;
    why.push("stale");
  }

  if (!input.hasImage) {
    score += 5;
    why.push("no_image");
  }

  if (score > 100) score = 100;
  return { score, reason: why.join(",") };
}
