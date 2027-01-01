/**
 * AI 爬虫策略单一真值源（纯模块：不依赖 Next / DB / `@/` 别名，只导出常量与纯函数）。
 *
 * 站点策略：只屏蔽 AI 厂商训练 / 批量语料爬虫，放行 AI 搜索引用（GEO）、用户触发型
 * AI 代访与普通用户。UA 按官方公布的 token 精确匹配，不做子串猜测。
 *
 * 分类依据（OpenAI / Anthropic 等厂商 2026 年官方分工）：
 * - 训练 / 批量语料抓取：GPTBot（OpenAI 训练）、ClaudeBot / Claude-Web / anthropic-ai
 *   （Anthropic 训练）、CCBot（Common Crawl）、Bytespider、meta-externalagent /
 *   meta-webindexer、Amazonbot、YouBot、cohere-ai、AI2Bot、EleutherAI 等；
 * - AI 搜索引用是另一套 token：OAI-SearchBot（OpenAI）、Claude-SearchBot（Anthropic）、
 *   PerplexityBot；搜索索引会带来引用回链，是 GEO 的目标入口，必须放行；
 * - 用户主动触发的代访又是另一套：ChatGPT-User、Claude-User、Claude-Agent、
 *   Perplexity-User、Meta-ExternalFetcher，等同于普通用户请求，必须放行；
 * - 传统搜索引擎（GEO_SEARCH_CRAWLERS）由 robots 的 `*` 组覆盖，永不拦。
 *
 * 拒绝组在 robots.txt 写 `Disallow: /`：其中 AI_OPT_OUT_TOKENS 只是训练 / grounding
 * 授权开关、本身不抓页面，屏蔽不影响 Googlebot / Applebot 正常收录与 AI Overviews，
 * 因此不进 nginx / fail2ban 的 UA 硬拦截；NON_AI_TOOL_CRAWLERS 属非 AI 厂商的 SEO /
 * 测绘工具，按边缘 UA 对齐口径一并纳入硬拦截。硬拦截只用 AI_EDGE_BLOCK_CRAWLERS 精确匹配。
 *
 * 无用爬虫（USELESS_BOT_TOKENS / USELESS_UA_PATTERNS）见文末分组：非搜索引擎、无引用
 * 回链价值，robots 与边缘 403 双层拦截；明确禁录清单防止误伤真机、健康检查与 CI。
 *
 * 单一真值源约束：新增 / 调整厂商 UA 只改本文件，禁止在 nginx 模板、fail2ban 配置、
 * robots 路由或巡检脚本里另写一份清单；放行组、边缘拦截组、正则来源与互不相交自检
 * 全部由本文件推导。保持 `.ts` 显式相对导入风格，便于 strip-types 直接 import。
 */

/** 拒绝组：训练 / 批量语料抓取 UA，顺序固定，即 robots.txt 的 `Disallow: /` 组输出顺序 */
export const AI_TRAINING_CRAWLERS = [
  "GPTBot",
  "ClaudeBot",
  "Claude-Web",
  "anthropic-ai",
  "CCBot",
  "Bytespider",
  "meta-externalagent",
  "meta-webindexer",
  "Amazonbot",
  "YouBot",
  "cohere-ai",
  "Google-Extended",
  "Applebot-Extended",
  "Google-CloudVertexBot",
  "AI2Bot",
  "EleutherAI",
  "HuggingFaceBot",
  "ElevenlabsCrawler",
  "SemrushBot",
  "AhrefsBot",
  "CensysInspect",
] as const;

/**
 * 训练 / grounding 的 opt-out token：这两个 UA 不抓页面，只是授权开关。
 * 写 Disallow: / 表示「不允许内容用于 Gemini / Apple Intelligence 训练」，
 * 不影响 Googlebot / Applebot 收录与 AI Overviews；写成 Allow 会语义反向。
 */
export const AI_OPT_OUT_TOKENS = ["Google-Extended", "Applebot-Extended"] as const;

/** 非 AI 厂商的 SEO / 测绘工具：同属 robots 拒绝组，也纳入边缘精确 UA 拦截 */
export const NON_AI_TOOL_CRAWLERS = ["SemrushBot", "AhrefsBot", "CensysInspect"] as const;

/** 不进边缘硬拦截的拒绝组成员：仅训练 / grounding opt-out token */
const EDGE_BLOCK_EXCLUSIONS = new Set<string>([...AI_OPT_OUT_TOKENS]);

/** 边缘硬拦截组：拒绝组去掉 opt-out token，供 nginx / fail2ban 精确 UA 匹配 */
export const AI_EDGE_BLOCK_CRAWLERS = AI_TRAINING_CRAWLERS.filter(
  (ua) => !EDGE_BLOCK_EXCLUSIONS.has(ua)
);

/** 放行组一：AI 搜索 / 引用型爬虫，带来 AI 搜索曝光与回链（GEO 目标入口） */
export const AI_SEARCH_CRAWLERS = ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"] as const;

/** 放行组二：用户主动触发的 AI 代访，等同普通用户请求 */
export const AI_USER_FETCHERS = [
  "ChatGPT-User",
  "Claude-User",
  "Claude-Agent",
  "Perplexity-User",
  "Meta-ExternalFetcher",
] as const;

/** 放行组三：无抓取副作用的良性 bot */
export const AI_BENIGN_BOTS = ["OAI-AdsBot"] as const;

/**
 * robots.txt 的完整放行组：搜索引用 + 用户代访 + 良性 bot。
 * UA 分组不合并 `*`，每个 token 都必须自带完整 allow / disallow（见 seo-geo.ts 的 buildRobots）。
 */
export const AI_ALLOW_GROUPS = [...AI_SEARCH_CRAWLERS, ...AI_USER_FETCHERS, ...AI_BENIGN_BOTS];

/** 传统搜索引擎：由 robots 的 `*` 组覆盖，任何拦截层都不得屏蔽 */
export const GEO_SEARCH_CRAWLERS = [
  "Googlebot",
  "Bingbot",
  "Baiduspider",
  "Applebot",
  "Sogou",
  "360Spider",
  "YandexBot",
  "DuckDuckBot",
  "PetalBot",
] as const;

/** 所有已知 UA token 的去重集合；顺序按「拒绝组 → 放行组 → GEO 组」确定性拼接 */
export const AI_ALL_KNOWN_TOKENS = [
  ...new Set<string>([...AI_TRAINING_CRAWLERS, ...AI_ALLOW_GROUPS, ...GEO_SEARCH_CRAWLERS]),
];

/** 边缘拦截的正则片段来源：调用方自行加大小写 / 边界包裹，不在本模块硬编码引擎方言 */
export function aiEdgeBlockRegexSource(): string {
  return AI_EDGE_BLOCK_CRAWLERS.join("|");
}

/**
 * 无用爬虫 token 精确清单（顺序固定）：非搜索引擎、无引用回链价值的杂鱼爬虫，屏蔽后
 * SEO / GEO 零损失。
 *
 * 来源：2027-01-01 生产 /var/log/nginx/xianbaoju.access.log 实测 200 命中
 * （YangmaoRadar 856/天、KeenableBot 1045/天、Go-http-client 2603/天、
 * LocalCouponReader 212/天等，完整数据见 artifacts/agent-tasks/bot-block-20270101/
 * 同目录 evidence 摘要）。分类：聚合站刷子（Yangmao* / ShiQuan / LitePrice / DealWatch /
 * Muse*）、扫描器（zgrab / Nmap / ReconX-L2S / visionheight / GenomeCrawlerd / SERanking
 * Backlinks）、库默认 UA（Go-http-client / undici / newspaper / WindowsPowerShell）与
 * 个人爬虫（Keenable* / LocalCouponReader / Infrawatch / Odin）。
 *
 * 明确禁录清单（防止未来误伤，永不加入本组）：
 * - `android`：token 边界会命中所有 Android 真机 UA（probe9.out 中 59/天的裸 `android`
 *   只能靠 nginx 正则整串匹配处理，不得进 token 清单）；
 * - `curl`：127.0.0.1 健康检查与用户自测必用（5710/天，多为本机）；
 * - `HeadlessChrome`：CI Playwright E2E 全走该 UA，屏蔽即全红；
 * - 裸 `Mozilla/5.0 (` 前缀类泛词：真实浏览器与放行组 UA 均以该前缀开头；
 * - 禁止按 IP / 国家拦截：会误伤真实用户与搜索引擎出口。
 */
export const USELESS_BOT_TOKENS = [
  "YangmaoRadar",
  "YangmaoDaily",
  "KabbiYangmaoCollector",
  "KeenableBot",
  "Keenable-User",
  "LocalCouponReader",
  "WindowsPowerShell",
  "newspaper",
  "undici",
  "Go-http-client",
  "Infrawatch",
  "GenomeCrawlerd",
  "SERankingBacklinksBot",
  "Odin",
  "zgrab",
  "ReconX-L2S",
  "visionheight",
  "MuseSpace",
  "Muse-PersonalAgent",
  "LitePrice",
  "DealWatch",
  "ShiQuan",
  "FreebieRadar",
  "Nmap",
] as const;

/**
 * 无用爬虫的整串 / 形态正则源清单（顺序固定）：这些是「正则源字符串」而非 RegExp 对象，
 * nginx PCRE 与 JS RegExp 语义一致；大小写不敏感由调用方处理（nginx ~* / JS `i` flag）。
 * token 清单（USELESS_BOT_TOKENS）覆盖「名字可精确枚举」的爬虫，这里覆盖伪装成裸
 * Mozilla 前缀的伪造 UA：
 * 1. 整串裸 `Mozilla/5.0`（96/天）；
 * 2. 裸 Windows 前缀整串 `Mozilla/5.0 (Windows NT 10.0; Win64; x64)`（106/天）；
 * 3. `Mozilla/5.0 Muse` 开头的 Muse hybrid monitor；
 * 4. Chrome UA 缺 `(KHTML, like Gecko)` 段 = 伪造浏览器：一网打尽 45 个腾讯云 IP 的
 *    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0` Linux 农场
 *    （23098/天），以及 `Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126` 之类。
 *    所有 2012 年后真实 Chrome UA 必含 `like Gecko` 段，Edge / 微信 / OAI-SearchBot 等
 *    UA 因含 `like Gecko` 或属放行组不受影响。
 */
export const USELESS_UA_PATTERNS = [
  "^Mozilla/5\\.0$",
  "^Mozilla/5\\.0 \\(Windows NT 10\\.0; Win64; x64\\)$",
  "^Mozilla/5\\.0 Muse",
  "^(?!.*like Gecko).*Chrome/",
] as const;

/** 边缘硬拦截全集：AI 训练抓取精确 token + 无用爬虫精确 token，供 nginx / fail2ban 对齐 */
export const EDGE_BLOCK_ALL_CRAWLERS = [...AI_EDGE_BLOCK_CRAWLERS, ...USELESS_BOT_TOKENS];

/** 无用爬虫组的边缘正则片段来源：镜像 aiEdgeBlockRegexSource，调用方自行加包裹 */
export function junkEdgeBlockRegexSource(): string {
  return USELESS_BOT_TOKENS.join("|");
}

/** 拒绝组与放行组 / GEO 组两两不得有交集：同一 UA 不能既被拦又被放行 */
export function policyGroupsAreDisjoint(): boolean {
  const training = new Set<string>(AI_TRAINING_CRAWLERS);
  const allow = new Set<string>(AI_ALLOW_GROUPS);
  const geo = new Set<string>(GEO_SEARCH_CRAWLERS);
  const useless = new Set<string>(USELESS_BOT_TOKENS);
  const overlap = (a: Set<string>, b: Set<string>) => [...a].some((ua) => b.has(ua));
  return (
    !overlap(training, allow) &&
    !overlap(training, geo) &&
    !overlap(allow, geo) &&
    // 无用组并入自检：任何放行 / GEO token 被列进无用组都意味着策略自相矛盾
    !overlap(useless, allow) &&
    !overlap(useless, geo)
  );
}
