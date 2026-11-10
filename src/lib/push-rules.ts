/**
 * 用户级推送规则（频道 / 关键词 / 最低价）的匹配逻辑。
 *
 * 独立成纯函数的原因：sendWebpush 依赖 web-push 与数据库，单测很难覆盖
 * 「这条线报该不该推给这个用户」；判定抽出来后可以脱离网络和 DB 做回归。
 */

export type PushRuleKind = "all" | "channel" | "keyword";

export const PUSH_RULE_KINDS: readonly PushRuleKind[] = ["all", "channel", "keyword"];

export type PushRule = {
  id: number;
  user_id: number;
  kind: string;
  value: string;
  min_price: number | null;
  enabled: number;
  created_at: string;
};

export type PushTarget = {
  title: string;
  channel_slug: string;
  price: number | null;
};

const MAX_KEYWORD = 30;

/** 关键词只留一行纯文本：去外链、压空白、截断，避免用户把整段标题贴成关键词 */
export function normalizeKeyword(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_KEYWORD);
}

export function isPushRuleKind(value: string): value is PushRuleKind {
  return (PUSH_RULE_KINDS as readonly string[]).includes(value);
}

/** 单条规则是否命中。价格门槛要求「有价格且不低于门槛」，无价格视为不命中 */
export function matchesPushRule(rule: PushRule, target: PushTarget): boolean {
  if (!rule.enabled) return false;
  if (rule.min_price !== null && rule.min_price !== undefined) {
    if (target.price === null || target.price === undefined) return false;
    if (target.price < rule.min_price) return false;
  }
  switch (rule.kind) {
    case "all":
      return true;
    case "channel":
      return rule.value !== "" && rule.value === target.channel_slug;
    case "keyword": {
      const keyword = rule.value.trim().toLowerCase();
      return keyword !== "" && target.title.toLowerCase().includes(keyword);
    }
    default:
      return false;
  }
}

/**
 * 多条规则是 OR 关系。
 *
 * 没有任何规则时返回 true：老订阅者从未配置过规则，必须继续收全站，
 * 否则升级当天所有历史订阅都会静默失效。
 */
export function shouldNotify(rules: PushRule[], target: PushTarget): boolean {
  if (rules.length === 0) return true;
  return rules.some((rule) => matchesPushRule(rule, target));
}
