/**
 * 上游正文短链的纯函数判定层（2026-12-10）。
 *
 * 背景：转发文案/来源页会把商品页塞进 t.cn、dwz.cn、url.cn、3.cn 这类短链，
 * 现状只有 `u.jd.com`（provider 自行跟随）与来源站同源 `/link|/go/<数字>` 会被解析。
 * 这里只做「能不能跟随、能不能无网络解包」的判定，不发任何请求、不读 env，
 * 因此可以被 "use client" 组件与 edge 侧安全引用（affiliate.ts 才负责真正的网络跟随）。
 *
 * 三条边界：
 * 1. 已知短链域名白名单很窄：只列真实见过的上游短链域，任意第三方 URL 一律不跟随。
 * 2. 来源站中转页必须与 sourceUrls **同源**，且路径形如 `/link|/go|/jump|/redirect/<数字>`。
 * 3. 解包只认 query 里的 http(s) 目标（最多两层），是否放行由调用方再过官方落地页白名单。
 */

/** 已知上游短链域（只做后缀匹配；path 为 `/` 的不算短链，避免误伤官网首页） */
const KNOWN_SHORTENER_HOSTS: ReadonlyArray<string> = [
  "3.cn",
  "t.cn",
  "dwz.cn",
  "url.cn",
  "suo.im",
  "sourl.cn",
  "w.url.cn",
];

/**
 * 正文 URL 字面量的截断边界：空白、引号、尖括号、中英文括号与中文标点、汉字。
 * 不含 `@`：尾部 `@昵称` 由 extractInboundUrls 在已知短链域上单独截断。
 * 排除 \u4e00-\u9fff 与 jd-union.ts 的 JD_DIRECT_RE 同口径：
 * 否则「…/A6abc今天10点开抢」会把中文吞进 URL，短链跟随必然失配。
 */
const INBOUND_URL_RE =
  /https?:\/\/[^\s"'<>()（）【】「」『』，。！？、；：\u201c\u201d\u2018\u2019\u4e00-\u9fff]+/gi;

/** 已知短链域尾巴上的 `@昵称`（可带 `?query` / `#hash`）；出现 `/`、`&`、`=` 就说明是 URL 语法 */
const MENTION_TAIL_RE = /^[A-Za-z0-9_.\-\u00b7\u30fb\u4e00-\u9fff]{1,32}(?:[?#].*)?$/;

/** 来源站中转页路径：/link|/go|/jump|/redirect/<数字> */
const SOURCE_REDIRECT_PATH_RE = /^\/(?:link|go|jump|redirect)\/\d+(?:\/|$)/;

/** 无网络解包只认这些 query 键，顺序即优先级 */
const EMBEDDED_TARGET_KEYS: ReadonlyArray<string> = [
  "url",
  "u",
  "target",
  "to",
  "redirect",
  "jump",
  "link",
];

const MAX_EMBEDDED_URL_LEN = 800;

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * 扫描正文里的 http(s) 字面量：按空白/中文标点/引号/括号截断，去掉尾部 `.,;:`；
 * 已知短链域再去掉尾部 `@昵称`（`https://t.cn/A6abc@Tom`）。去重保序，最多 `max` 条。
 * 非法输入返回空数组，不抛错。
 */
export function extractInboundUrls(text: string, max = 8): string[] {
  if (typeof text !== "string" || !text) return [];
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 8;
  if (limit === 0) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(INBOUND_URL_RE)) {
    if (out.length >= limit) break;
    let raw = (match[0] ?? "").replace(/[.,;:]+$/, "");
    if (!raw) continue;
    if (isKnownShortenerUrl(raw)) {
      const at = raw.lastIndexOf("@");
      if (at > 0) {
        const tail = raw.slice(at + 1);
        const queryIndex = raw.indexOf("?");
        const hashIndex = raw.indexOf("#");
        const inQuery = queryIndex >= 0 && at > queryIndex && (hashIndex < 0 || at < hashIndex);
        // query 里的 `@` 是合法字符（`?x=a@b`），只有 path 尾部的 `@昵称` 才截断
        if (!inQuery && (tail === "" || MENTION_TAIL_RE.test(tail))) raw = raw.slice(0, at);
      }
    }
    if (!parseHttpUrl(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * 已知上游短链域：host 后缀匹配白名单，且 path 不能是 `/`（首页不是短链）。
 * 刻意不包含 u.jd.com / tb.cn / m.tb.cn / s.click.taobao.com / uland.taobao.com /
 * p.pinduoduo.com：这些由既有 provider 自行解析，本层再跟一次只会重复计费。
 */
export function isKnownShortenerUrl(raw: string): boolean {
  const url = parseHttpUrl(
    String(raw ?? "")
      .trim()
      .slice(0, 2048)
  );
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (!KNOWN_SHORTENER_HOSTS.some((domain) => hostMatches(host, domain))) return false;
  return url.pathname !== "/" && url.pathname !== "";
}

/**
 * 来源站自己的中转页：http(s) + origin 在给定集合内 +
 * 路径 `/link|/go|/jump|/redirect/<数字>`，或 `/jump?u=<目标>` 形态。
 * origins 只应由 sourceUrls 推导，绝不能用正文里随机 URL 的 origin。
 */
export function isSourceRedirectUrl(raw: string, origins: ReadonlySet<string>): boolean {
  const url = parseHttpUrl(
    String(raw ?? "")
      .trim()
      .slice(0, 2048)
  );
  if (!url) return false;
  if (!origins || !origins.has(url.origin)) return false;
  if (SOURCE_REDIRECT_PATH_RE.test(url.pathname)) return true;
  return url.pathname === "/jump" && url.searchParams.has("u");
}

/** 取 query 里第一个 http(s) 目标（URLSearchParams 已解码一次；必要时再解一层） */
function firstHttpParam(url: URL): string | null {
  for (const key of EMBEDDED_TARGET_KEYS) {
    const value = url.searchParams.get(key);
    if (!value) continue;
    let target = value.trim();
    if (!/^https?:\/\//i.test(target)) {
      try {
        target = decodeURIComponent(target);
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//i.test(target)) continue;
    return target;
  }
  return null;
}

/**
 * 无网络解包：从 `?url=` / `?u=` / `?target=` 等参数取内层 http(s) 地址。
 * 最多解两层（wrapper 里再套 wrapper），防循环；超长（>800）、非 http(s)、解析失败返回 null。
 * 返回值是否可信由调用方再过官方落地页白名单，这里不做白名单判断。
 */
export function embeddedTargetOf(raw: string): string | null {
  const outer = parseHttpUrl(
    String(raw ?? "")
      .trim()
      .slice(0, 2048)
  );
  if (!outer) return null;
  let target = firstHttpParam(outer);
  if (!target) return null;
  const nested = parseHttpUrl(target);
  if (nested) {
    const deeper = firstHttpParam(nested);
    if (deeper) target = deeper;
  }
  if (target.length > MAX_EMBEDDED_URL_LEN) return null;
  return target;
}
