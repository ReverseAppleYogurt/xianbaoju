/**
 * 用户内容围栏的单一真源。
 *
 * 保留名只用于账号昵称/展示名称：站点正文里「线报」是正常业务词，不能一刀切。
 * 内容违规只拦高置信违法推广/仇恨暴力表达，避免把反诈科普、新闻报道误判成违规。
 */

export const RESERVED_NAME_TERMS: readonly string[] = [
  "线报局",
  "线报",
  "仙宝聚",
  "仙宝局",
  "线报酷",
  "xianbaoju",
  "xianbaoju.com",
  "www.xianbaoju.com",
];

export const RESERVED_NAME_MESSAGE = "该名称包含平台保留字，请更换后重试。";
export const NAME_VIOLATION_MESSAGE = "名称不符合平台规范，请更换后重试。";
export const CONTENT_VIOLATION_MESSAGE = "内容包含违法违规或不符合社区规范的信息，请修改后提交。";

// C（Cc/Cf/Co/Cn 等全部控制、私用、未分配码位）与 M 必须整体剔除：只列几个零宽码位会漏掉 U+E000、U+FE0F、U+034F 等字符。
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\p{C}\p{M}]/gu;
const SEPARATORS = /[\s\p{P}\p{S}]/gu;
const LEET: Record<string, string> = {
  "@": "a",
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
};
const VARIANTS: Record<string, string> = {
  線: "线",
  報: "报",
  寳: "宝",
  寚: "宝",
};

// 受限的西里尔同形字 → 拉丁：仅收字形几乎与拉丁一致的字母，不做整表音译，
// 避免把正常中文/日文/俄文词误归一成保留名或违禁词。
// а U+0430→a, е U+0435→e, і U+0456→i, ј U+0458→j, к U+043A→k, м U+043C→m,
// о U+043E→o, р U+0440→p, с U+0441→c, у U+0443→y, х U+0445→x
const HOMOGLYPHS: Record<string, string> = {
  а: "a",
  е: "e",
  і: "i",
  ј: "j",
  к: "k",
  м: "m",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
};
const HOMOGLYPH_RE = /[аеіјкмопрсху]/g;

/** 归一化只用于比对，不改写入库内容：全角、分隔符、零宽字符和常见形近字不再能绕过名单。 */
function compact(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(INVISIBLE, "")
    .replace(/[@013457]/g, (ch) => LEET[ch] ?? ch)
    .replace(/[線報寳寚]/g, (ch) => VARIANTS[ch] ?? ch)
    .replace(HOMOGLYPH_RE, (ch) => HOMOGLYPHS[ch] ?? ch)
    .replace(SEPARATORS, "");
}

const RESERVED_NAME_KEYS = RESERVED_NAME_TERMS.map(compact);

// 直接违禁：无论套上什么「科普/举报」外壳都不豁免。
const PROHIBITED_PATTERNS: readonly RegExp[] = [
  /(组织卖淫|介绍卖淫|卖淫服务|嫖娼服务|色情服务|淫秽视频|裸聊服务|成人视频资源|代找小姐)/,
  /(线上赌场|网络赌场|开设赌场|博彩平台|投注平台|开户送彩金)/,
  /(贩卖毒品|出售毒品|毒品交易|贩卖冰毒|出售海洛因|吸毒工具)/,
  /(买卖枪支|枪支弹药|管制刀具|爆炸物|制作炸弹)/,
  /(刷单返利|代开发票|办假证|诈骗教程|洗钱通道|跑分平台|教你诈骗)/,
  /(雇凶杀人|恐怖袭击|极端主义|宣扬暴力)/,
  /(仇恨言论)/,
  /(出售个人信息|买卖个人信息|发起人肉搜索|泄露身份证)/,
  /(casino|pornhub|escortservice|moneylaundering|hirekiller)/,
];

// 语境敏感：举报/反诈文案会正常使用这些词，带促销/教唆动作时才拦。
const CONTEXT_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(赌博网站.*(开户|代理|送彩金|投注|下注|注册送|注册领|注册即送)|(开户|代理|送彩金|投注|下注|注册送|注册领|注册即送).*赌博网站|网络赌博.*(平台|教程|技巧))/,
  /招募.*杀猪盘/,
  /宣扬(种族|性别|地域)歧视/,
];
const EXEMPT_CONTEXT = /(举报|防范|反诈|揭露|警惕|科普|识别|打击|案例)/;
// 裸「注册」不是促销信号（反诈科普常用「注册陷阱/风险」）；只把「注册送/领」算行动号召。
const PROMO_ACTION =
  /(开户|投注|下注|送彩金|返水|代理|注册送|注册即送|注册领|联系我|联系方式|加我|详聊|低价出|qq|扣扣|微信|薇信|威信|wx|vx|v我|加v|wechat|telegram|tg|电报|私聊)/;

function hasPromoIntent(normalized: string): boolean {
  return PROMO_ACTION.test(normalized);
}

/** 账号昵称、评论昵称、频道/来源/广告名称等「名称」字段。 */
export function findReservedNameProblem(value: string): string | null {
  const normalized = compact(value);
  if (!normalized) return null;
  return RESERVED_NAME_KEYS.some((term) => term && normalized.includes(term))
    ? RESERVED_NAME_MESSAGE
    : null;
}

/** 评论正文、反馈、线报正文、导入内容等对外可见或入库的文本。 */
export function findContentProblem(value: string): string | null {
  const normalized = compact(value);
  if (!normalized) return null;
  if (PROHIBITED_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return CONTENT_VIOLATION_MESSAGE;
  }
  const sensitive = CONTEXT_SENSITIVE_PATTERNS.some((pattern) => pattern.test(normalized));
  if (sensitive && !(EXEMPT_CONTEXT.test(normalized) && !hasPromoIntent(normalized))) {
    return CONTENT_VIOLATION_MESSAGE;
  }
  return null;
}

/** 名称同时受保留字与内容规范约束，返回统一提示，不回显命中的词。 */
export function findNameProblem(value: string): string | null {
  return findReservedNameProblem(value) ?? findContentProblem(value);
}
