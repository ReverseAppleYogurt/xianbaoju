/**
 * 标题压缩与信息抽取。
 * 有 AI_API_KEY 时走 OpenAI 兼容接口（DeepSeek / Qwen / 任意兼容服务），
 * 没有 key 时走确定性规则，保证管线离线也能跑通。
 */

const MAX_TITLE = 30;

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;

const NOISE_RE = /(\[图\]|【图】|点击链接|网页链接|https?:\/\/\S+)/g;

const RISK_WORDS = [
  "赌博",
  "博彩",
  "时时彩",
  "代开发票",
  "套现",
  "洗钱",
  "套利教程",
  "身份证收",
  "刷单",
  "贷款包过",
];

export function detectPlatform(text: string): string {
  const map: [string, string][] = [
    ["京东", "京东"],
    ["jd.com", "京东"],
    ["淘宝", "淘宝"],
    ["天猫", "淘宝"],
    ["taobao", "淘宝"],
    ["拼多多", "拼多多"],
    ["百亿补贴", "拼多多"],
    ["美团", "美团"],
    ["饿了么", "饿了么"],
    ["抖音", "抖音"],
    ["唯品会", "唯品会"],
    ["工行", "工行"],
    ["建行", "建行"],
  ];
  for (const [key, value] of map) {
    if (text.includes(key)) return value;
  }
  return "";
}

/** 强到手价语境：「到手/实付/券后/折后/特价/仅需/低至」+ 可选的冒号/货币符号 + 数字 */
const STRONG_PRICE_RE =
  /(?:到手价?|实付|券后价?|折后价?|特价|仅需|低至)\s*[:：]?\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)(?![件箱个只瓶包盒套台双支张枚粒袋批人次层楼页折])/;

/** 非到手价标签（原价/划线价/运费/定金…）：紧跟其后的数字不得当到手价 */
const NON_DEAL_LABEL_BEFORE_RE =
  /(?:原价|原售价|日常价|市场价|划线价|专柜价|吊牌价|参考价|门市价|价值|运费|定金|直降|领券|已售|优惠|立减)\s*[:：]?\s*$/;

/** 取数字前回看 8 个字符，判断是否紧跟在非到手价标签之后 */
function afterNonDealLabel(raw: string, index: number): boolean {
  return NON_DEAL_LABEL_BEFORE_RE.test(raw.slice(Math.max(0, index - 8), index));
}

/**
 * 标题抽价（比 extractPriceFromContent 宽松：额外接受裸的「N元/块/r/R」）。
 *
 * 优先级：强到手语境 > 「¥/￥+数字」> 「N元/块/r/R」；后两者都跳过
 * 原价/日常价/划线价/市场价/运费/定金 等非到手价标签后的数字，
 * 避免把「原价¥199」写成到手价。量词误抽（到手2件）与正文抽价共用同一口径。
 */
export function extractPrice(text: string): number | null {
  const raw = String(text ?? "");
  if (!raw.trim()) return null;
  // 强到手语境优先：「原价¥199 到手¥39」「原价199元 券后39元」都必须取到手价
  const keyword = raw.match(STRONG_PRICE_RE);
  if (keyword) return Number(keyword[1]);
  // 「¥42.34」「￥35.5」这类不带单位的写法在微博/线报里最常见
  const symbolRe = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/g;
  let s: RegExpExecArray | null;
  while ((s = symbolRe.exec(raw)) !== null) {
    if (afterNonDealLabel(raw, s.index)) continue;
    return Number(s[1]);
  }
  // 「29.9元 / 29.9块 / 29.9r」同样跳过前缀标签（原价199元 / 运费10元）
  const unitRe = /(\d+(?:\.\d{1,2})?)\s*(?:元|块|r|R)/g;
  let m: RegExpExecArray | null;
  while ((m = unitRe.exec(raw)) !== null) {
    if (afterNonDealLabel(raw, m.index)) continue;
    return Number(m[1]);
  }
  return null;
}

/**
 * 正文价格回退抽取：只认强到手价语境，宁缺毋滥。
 *
 * 1. 「到手/到手价/实付/券后(价)/折后(价)/特价/仅需/低至」+ 可选冒号/货币符号 + 数字（可带「元」）；
 * 2. 「¥/￥ + 数字」，但紧邻其前是「原价/日常价/市场价/划线价」等非到手价标签时跳过。
 *
 * 不匹配裸的「N元」：像「满200减20元券」「原价 99 元」这类门槛/原价/券额
 * 绝不能被当成到手价写进 posts.price。
 */
export function extractPriceFromContent(text: string): number | null {
  const raw = String(text ?? "");
  if (!raw.trim()) return null;
  const keyword = raw.match(STRONG_PRICE_RE);
  if (keyword) return Number(keyword[1]);
  const symbolRe = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/g;
  let m: RegExpExecArray | null;
  while ((m = symbolRe.exec(raw)) !== null) {
    if (afterNonDealLabel(raw, m.index)) continue;
    return Number(m[1]);
  }
  return null;
}

export function hasRisk(text: string): boolean {
  return RISK_WORDS.some((w) => text.includes(w));
}

function clean(raw: string): string {
  return raw
    .replace(EMOJI_RE, "")
    .replace(NOISE_RE, " ")
    .replace(/右上角[.。•·…\s]*.*$/, "")
    .replace(/^\s*\d+\s+/, "")
    .replace(/^\s*[快急！!]\s*/, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s*[.。…]{2,}\s*$/, "")
    .trim();
}

function clip(text: string, max = MAX_TITLE): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/** 去重 / 列表预览用的短标题（30 字 + 省略号），口径与历史数据保持一致 */
export function shortenTitle(text: string, max = MAX_TITLE): string {
  return clip(text, max);
}

/** 规则版标题：保价格、保机制词、去语气词与链接 */
export function ruleTitle(raw: string, maxTitle = MAX_TITLE): string {
  let text = clean(raw);
  text = text.replace(/^(线报|羊毛|好价|爆料)[：:]\s*/, "");
  text = text.replace(/[!！~～]{2,}/g, "！");
  text = text.replace(/(有没有|有没有人|姐妹们|家人们|速冲|冲冲冲|赶紧)/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (!text) text = "新线报";
  return clip(text, maxTitle);
}

type LlmResult = { title: string; engine: "llm" | "rule" };

async function llmTitle(raw: string, platform: string, maxTitle = MAX_TITLE): Promise<LlmResult> {
  const base = process.env.AI_BASE_URL || "https://api.deepseek.com/v1";
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL || "deepseek-chat";
  const fallback: LlmResult = { title: ruleTitle(raw, maxTitle), engine: "rule" };
  if (!key) return fallback;

  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 80,
        messages: [
          {
            role: "system",
            content: `你是中文优惠线报编辑。把用户给的原文整理成一条标题：不超过${maxTitle}个字符，保留价格、券额、件数等关键数字与机制词（领券/叠加/拍2件/国补后），去掉表情、链接、口语寒暄和夸张词。只输出标题本身，不要引号。`,
          },
          {
            role: "user",
            content: `${platform ? `平台：${platform}\n` : ""}原文：${raw.slice(0, 500)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return fallback;
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) return fallback;
    return { title: clip(clean(content), maxTitle), engine: "llm" };
  } catch {
    return fallback;
  }
}

/**
 * 标题重写。
 *
 * `maxTitle` 默认仍是 30（列表卡片 / 去重口径），入库时传更大的值：
 * 原来对所有来源一律压到 30 字，聚合站的长标题会被永久截断成
 * 「SIINSIIN服饰合集39.9元起，微压瘦腿袜69.9元，…」，尾部商品名与价格全丢，
 * 而且省略号是**存进库**的，展示层再想还原也还原不回来。
 */
export async function rewriteTitle(
  raw: string,
  platform = "",
  maxTitle = MAX_TITLE
): Promise<LlmResult> {
  return llmTitle(raw, platform, maxTitle);
}
