import { isAllowedUrl, safeHost } from "./allowlist.ts";
import { isJdShortLink } from "./jd-union-pure.ts";

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** XML 1.0 不允许的码点；RSS / sitemap 必须过滤，否则整份文档不可解析 */
const XML_ILLEGAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

function dropLoneSurrogates(text: string): string {
  let out = "";
  for (const ch of text) {
    // for...of 按码点迭代：合法 emoji 是长度 2 的字符串，孤立代理项长度为 1
    if (ch.length === 1) {
      const code = ch.charCodeAt(0);
      if (code >= 0xd800 && code <= 0xdfff) continue;
    }
    out += ch;
  }
  return out;
}

/** HTML 转义 + XML 合法字符清洗，供 RSS / sitemap 的所有插值统一使用 */
export function escapeXml(input: string): string {
  return escapeHtml(dropLoneSurrogates(String(input ?? ""))).replace(XML_ILLEGAL_RE, "");
}

/**
 * RSS / 邮件等外发渠道只有绝对 URL 可点：把 renderContent 生成的站内 /jump 相对链接补全。
 * 只改 href="/jump?（renderContent 的固定写法），不动锚文本/title/其他 href，保持纯函数。
 */
export function absoluteJumpLinks(html: string, base: string): string {
  const root = String(base ?? "").replace(/\/+$/, "");
  return String(html ?? "").replace(/href="\/jump\?/g, `href="${root}/jump?`);
}

/**
 * URL 内允许出现的字符：只认 RFC 3986 的 ASCII 保留/非保留字符。
 *
 * 不能用 `[^\s<>"']+`：淘宝/京东转发文案里短链紧贴正文，
 * 形如 `卫衣https://m.tb.cn/h.jQc8iSU②拍1件，凑后可退https://m.tb.cn/h.j9sOzjv`，
 * 否定字符类会把中间的中文、①② 序号乃至**第二条短链**一起吞进 href，
 * 用户点开的是一个拼错的地址（淘宝返回「页面不存在」）。中文、全角标点、
 * 序号/箭头符号都不在字符集内，匹配到它们就自然终止。
 */
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/g;

/**
 * 紧贴 URL 的 ASCII 尾标点（全角标点不在 URL 字符集内，无需处理）。
 *
 * 额外剥离尾部 `@`：转发文案常写成 `https://u.jd.com/mgj0y5t@` 或
 * `https://u.jd.com/mgj0y5t@张三`，这里的 `@` 是提及符/分隔符而非 URL 的一部分。
 * `@` 在 URL_RE 字符集内（userinfo 需要），若不在此剥离就会进 href，
 * `/jump` 会 302 到带尾 `@` 的错链，用户落到平台首页/频控页。
 * 只处理末尾，路径/查询里的合法 `@`（userinfo、`?x=a@b`）不受影响。
 */
const URL_TRAILING_RE = /[.,;:!?'"@]+$/;

/** 已知短链 host：只有这些 host 的 path 里出现 `@` 才按「提及符」截断 */
const SHORT_LINK_HOSTS: ReadonlyArray<string> = [
  "u.jd.com",
  "3.cn",
  "tb.cn",
  "p.pinduoduo.com",
];

/**
 * 截掉短链 path 里的 `@` 及其后内容。
 *
 * 转发文案常写成 `https://u.jd.com/mgj0y5t@Tom`：`@` 后面是 ASCII 昵称，
 * 不在尾标点集合里，URL_TRAILING_RE 管不到，整个 `@Tom` 会进 href，
 * `/jump` 302 到带 `%40` 的错链。这里只在已知短链 host 的 path 上截断，
 * 避免误伤 `item.jd.com/1.html?x=a@b` 这类合法查询参数。
 *
 * 返回值必须是入参的前缀：renderInline 用 `match[0].slice(raw.length)`
 * 把剩余文本按原样转义回正文，截出非前缀会丢字符。
 */
function stripShortLinkMention(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  // userinfo 里的 `@` 是 URL 语法的一部分，不能当作提及符
  if (parsed.username || parsed.password) return url;
  const host = parsed.hostname;
  if (!SHORT_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return url;
  const at = parsed.pathname.indexOf("@");
  // at === 0 是异常 path，at === 1 只剩一个字符，都不像 token，保持原样
  if (at <= 1) return url;
  const cut = `${parsed.origin}${parsed.pathname.slice(0, at)}`;
  // host 大小写/默认端口被 URL 规范化时 cut 可能不是原串前缀，此时宁可不截
  return url.startsWith(cut) ? cut : url;
}

/**
 * 步骤符：教程类文案用 ①②③ / ➠➡ 串起多个动作，前端按步断行才读得下去。
 * 这些码点不会出现在 URL 字符集里，先断行再 linkify 不会误伤链接。
 */
const STEP_MARK_RE = /[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳❶❷❸❹❺❻❼❽❾❿➀➁➂➃➄➅➆➇➈➉➠➡➢➣➤➥➦➧➨➩➪➫➬➭➮➯➱➲➳➔→]/g;

/**
 * 展示前的分段：把「一整行、链接与中文粘连」的采集正文拆成可读的多行。
 *
 * 只在渲染前做，不改 `posts.content`：正文还喂着 FTS 检索与 `pickShopLink`
 * 的短链解析，入库时插空格/换行会改变这两处的匹配边界。
 * 规则：每条 URL 独占一行；步骤符另起一段；压缩多余空行与行尾空白。
 */
export function segmentContent(text: string): string {
  if (!text) return "";
  return text
    .replace(/\r\n?/g, "\n")
    .replace(URL_RE, (url) => `\n${url}\n`)
    .replace(STEP_MARK_RE, (mark) => `\n\n${mark}`)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

type RenderContentOptions = {
  /** 默认 true：无 postId 时京东短链仍走历史 /jump 例外；false 则直连原链 */
  jumpJdShortWithoutPost?: boolean;
};

/**
 * 纯文本 -> 安全 HTML（保留换行、自动识别链接、长文案自动分段）。
 * postId 可选：详情页传入后写进 /jump 的 p 参数，供跳转时定位库内已转链的推广链；
 * 正文无需改动。活动页等无帖子上下文的调用方可传 opts 关闭京东短链的 /jump 例外。
 */
export function renderContent(
  text: string,
  postId?: number | null,
  opts?: RenderContentOptions
): string {
  if (!text) return "";
  const ctx =
    Number.isInteger(postId) && (postId as number) > 0 ? { postId: postId as number } : {};
  return segmentContent(text)
    .split(/\n{2,}/)
    .map((block) => `<p>${renderInline(block, ctx, opts)}</p>`)
    .join("");
}

/**
 * 块内渲染：按 URL 切片，URL 之外一律转义，`<a>` 只包住链接本身。
 *
 * 先切片再转义（而非原先的「整体转义后用正则替换」）：转义会把 `&` 变成
 * `&amp;`、`'` 变成 `&#39;`，这些实体字符再被 URL 字符类吃掉就会污染 href。
 */
function renderInline(
  block: string,
  ctx: { postId?: number } = {},
  opts?: RenderContentOptions
): string {
  let out = "";
  let last = 0;
  for (const match of block.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    const raw = stripShortLinkMention(match[0].replace(URL_TRAILING_RE, ""));
    out += escapeHtml(block.slice(last, start));
    out += linkOrText(raw, ctx.postId, opts);
    out += escapeHtml(match[0].slice(raw.length));
    last = start + match[0].length;
  }
  return (out + escapeHtml(block.slice(last))).replace(/\n/g, "<br />");
}

/**
 * 正文内超过这个长度的链接改用平台短标签。
 * 联盟长链（`s.click.taobao.com/t?union_lens=…`）常有上千字符，明文会把一段正文
 * 铺成十几行；短链（`m.tb.cn/h.xxxxxxxx`，20 字符上下）仍显示原地址，方便复制/核对。
 */
const LONG_URL_CHARS = 80;

/** 平台短标签：命中域名后缀即用平台名，未命中回落 hostname */
const HOST_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["taobao.com", "淘宝"],
  ["tb.cn", "淘宝"],
  ["tmall.com", "天猫"],
  ["tmall.hk", "天猫"],
  ["jd.com", "京东"],
  ["3.cn", "京东"],
  ["pinduoduo.com", "拼多多"],
  ["yangkeduo.com", "拼多多"],
];

function linkLabel(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "打开链接";
  }
  const hit = HOST_LABELS.find(([h]) => host === h || host.endsWith(`.${h}`));
  return hit ? `前往${hit[1]} · 打开链接` : `${host} · 打开链接`;
}

/**
 * 有 postId（详情页）时，这些形态都能在 /jump 里命中库内已转链结果，统一走中转：
 * 京东短链 / 商品直链、淘宝（taobao/tmall/tmall.hk/tb.cn 含子域）与联盟长链、
 * 拼多多商品域。非白名单域名在外层 isAllowedUrl 已被拦掉，不会借 /jump 变开放重定向。
 *
 * 域名口径复用 allowlist.safeHost（纯函数，可进浏览器 bundle）+ 后缀匹配，
 * 与 tb-union.ts 的 TB_URL_RE 同域；不把那条正则复制进客户端代码。
 *
 * 无 postId 的上下文（活动页等）没有帖子可查库，默认保持原有直连行为：
 * 京东短链是历史例外（一直走 /jump），调用方可传 jumpJdShortWithoutPost:false
 * 关掉这个无归因中转例外；其余链接不动。
 */
const POST_JUMP_JD_HOSTS: ReadonlyArray<string> = [
  "item.jd.com",
  "pro.jd.com",
  "pro.m.jd.com",
  "m.jd.com",
  "jingfen.m.jd.com",
];
const POST_JUMP_TB_DOMAINS: ReadonlyArray<string> = [
  "taobao.com",
  "tmall.com",
  "tmall.hk",
  "tb.cn",
];
const POST_JUMP_PDD_DOMAINS: ReadonlyArray<string> = ["pinduoduo.com", "yangkeduo.com"];

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function shouldJumpViaPost(url: string, postId?: number, opts?: RenderContentOptions): boolean {
  if (opts?.jumpJdShortWithoutPost !== false && isJdShortLink(url)) return true;
  if (!postId) return false;

  const host = safeHost(url).replace(/\.$/, "");
  if (!host) return false;
  return (
    POST_JUMP_JD_HOSTS.includes(host) ||
    POST_JUMP_TB_DOMAINS.some((domain) => hostMatchesDomain(host, domain)) ||
    POST_JUMP_PDD_DOMAINS.some((domain) => hostMatchesDomain(host, domain))
  );
}

/**
 * 链接渲染：白名单内且可转链的链接 href 走站内 /jump，不直连上游送佣金。
 * 锚文本 / title / target / rel 的行为与原先一致：短链显示原地址便于复制核对，
 * 长链显示平台短标签并把完整地址放 title。
 */
function linkOrText(url: string, postId?: number, opts?: RenderContentOptions): string {
  if (!isAllowedUrl(url, [])) return escapeHtml(url);

  const jump = shouldJumpViaPost(url, postId, opts);
  const attribution = jump && postId ? `&p=${postId}` : "";
  const href = escapeHtml(jump ? `/jump?u=${encodeURIComponent(url)}${attribution}` : url);
  if (url.length <= LONG_URL_CHARS) {
    return `<a href="${href}" target="_blank" rel="nofollow noopener noreferrer">${escapeHtml(
      url
    )}</a>`;
  }
  // 长链：显示平台短标签，完整地址放 title（title 用原链，便于人工核对）
  return `<a href="${href}" title="${escapeHtml(url)}" target="_blank" rel="nofollow noopener noreferrer">${escapeHtml(
    linkLabel(url)
  )}</a>`;
}

/** 去掉 HTML 标签（RSS 摘要里常带 <p> <img>） */
export function stripTags(html: string): string {
  return (html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 未成对的 UTF-16 代理项。HTML 属性经 UTF-8 传出时会被替换成 U+FFFD，
 * 而 RSC flight 里的 `\ud83d` 转义在浏览器里仍还原成孤立代理项；
 * 两端字符串不一致会让 React 在 hydration 时判定属性不匹配（首页 data-tooltip）。
 *
 * 刻意不用正则 lookbehind：html.ts 会随 client component 进浏览器 bundle，
 * Safari < 16.4 解析 lookbehind 会直接抛 SyntaxError，整页脚本挂掉。
 */
function stripLoneSurrogates(text: string): string {
  // 快路径：绝大多数文本没有孤立代理项，先扫描再决定是否重建
  let dirty = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else {
        dirty = true;
        break;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return text;

  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      // 合法代理对原样保留；孤立高位丢弃
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      // 普通字符保留；孤立低位丢弃
      out += text[i];
    }
  }
  return out;
}

/** 按 UTF-16 码元截断，但不把 emoji / 数学字母等代理对切一半 */
function truncateUtf16(text: string, max: number): string {
  const safe = stripLoneSurrogates(text);
  if (max <= 0) return "";
  if (safe.length <= max) return safe;
  const last = safe.charCodeAt(max - 1);
  // 截到高位代理项时回退一个码元，避免输出没有配对低位的半个 emoji
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${safe.slice(0, end)}…`;
}

/** 提取纯文本（用于 tooltip / 摘要） */
export function plainText(text: string, max = 320): string {
  const normalized = (text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateUtf16(normalized, max);
}

/**
 * 剥掉采集模板行（「来源：…」「抓取时间：…」）。
 *
 * 历史数据（约 9900 条）在入库时把这两行拼进了正文；新的入库逻辑已不再写，
 * 但展示层仍需兼容存量。它们对悬停预览、meta description、OG 分享卡片、
 * JSON-LD 摘要都是噪声，统一在这里去掉，避免每个调用点各写一份正则。
 */
const TEMPLATE_LINE_RE = /^(?:来源|抓取时间)\s*[:：].*$/gm;

export function stripTemplateLines(text: string): string {
  return String(text ?? "").replace(TEMPLATE_LINE_RE, " ");
}

export function excerpt(text: string, max = 110): string {
  const t = plainText(stripTemplateLines(text), max + 40).replace(/\s+/g, " ");
  return truncateUtf16(t, max);
}
