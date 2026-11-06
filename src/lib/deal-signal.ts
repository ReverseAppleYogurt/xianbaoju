/**
 * 「这条像不像线报」的信号正则（纯常量，无依赖，便于单测与各处复用）。
 * 论坛/小组版块的闲聊帖（「ios 27可以地区了」「20点」）没有价格或优惠机制，不该入库。
 */
export const DEFAULT_DEAL_PATTERN =
  "([¥￥]\\s*\\d+|\\d+(?:\\.\\d+)?\\s*(?:元|块|折|亓)|券|满\\s*\\d+|立减|到手|补贴|津贴|秒杀|特价|直降|清仓|免单|免邮|半价|优惠|红包|返现|叠加|凑单|拍\\s*\\d+|领\\s*\\d+)";

/** 判断文本是否带价格/优惠信号 */
export function hasDealSignal(text: string): boolean {
  return new RegExp(DEFAULT_DEAL_PATTERN).test(String(text ?? ""));
}
