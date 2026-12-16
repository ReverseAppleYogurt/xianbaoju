/**
 * 零 Node 依赖的纯判定函数。
 * html.ts 会被 "use client" 组件（feed.tsx）引用，因此这里不能出现 node:crypto / node:net / process.env。
 */

/* ---------------- 场景权限判定 ---------------- */

/**
 * 京东联盟 `promotionCodeReq.sceneId` 的权限边界：
 *
 * - `sceneId=1`：只接受联盟商品 ID / 京粉 `jingfen.jd.com/detail/<id>.html` 链接（活动页同样可转）。
 *   把主站数字 SKU（`item(?:.m)?.jd.com/<数字>.html`）塞进 sceneId=1 的请求，网关必然返回
 *   业务码 `2001707`（sceneId 与物料不匹配）。
 * - `sceneId=2`：支持主站 SKU，但需要单独向平台申请枚举权限；未开通时网关返回 `2001706`。
 *
 * 生产当前是 `JD_UNION_SCENE_ID=1`（权限未开通），所以主站 SKU 在本地就应判为不可转，
 * 不再发注定失败的请求。等权限开通并把 env 显式改成 `2` 后，同一份代码自然放行 SKU。
 */
export function canPromoteInScene(
  sceneId: string,
  materialType: "sku" | "activity" | "jingfen"
): boolean {
  if (materialType === "sku") return sceneId === "2";
  return true;
}

/* ---------------- 上游短链 / 落地页判定 ---------------- */

/**
 * 上游推广残留：u.jd.com / 3.cn 短链、京粉域、utm_campaign、utm_medium=jingfen。
 * 用于 /go 存量兜底与 target_url 拒绝判定。
 */
export function isUpstreamAffiliateUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === "u.jd.com" || host.endsWith(".u.jd.com")) return true;
  if (host === "3.cn" || host.endsWith(".3.cn")) return true;
  if (host === "jingfen.jd.com" || host.endsWith(".jingfen.jd.com")) return true;
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === "utm_campaign") return true;
  }
  if (url.searchParams.getAll("utm_medium").some((v) => v.toLowerCase() === "jingfen")) return true;
  return false;
}

/**
 * 京粉「联盟商品ID」落地页：sceneId=1 可直接下发给 promotion.common.get。
 * detail 段只接受数字 6–20 位，或 base64url 风格加密 ID（[A-Za-z0-9_]{40,80}）；
 * 仍禁止把 jingfen.jd.com/item/abc、utm_medium=jingfen 等上游归因残留误判成可转链输入。
 */
export function isJingfenDetailUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host !== "jingfen.jd.com" && host !== "jingfen.m.jd.com") return false;
  return /^\/detail\/(?:\d{6,20}|[A-Za-z0-9_]{40,80})\.html\/?$/i.test(url.pathname);
}

/**
 * 只拦「真·短链」：u.jd.com 路径必须是 7 位以上 base62 token，3.cn 一律拦。
 * 收窄到 7 位是为了不误伤存量里 /abc、/a1 这类普通 jd.com 链接（既有测试依赖它们照常入库/渲染）。
 */
export function isJdShortLink(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === "u.jd.com" || host.endsWith(".u.jd.com")) {
    return /^\/[A-Za-z0-9]{7,}/.test(url.pathname);
  }
  if (host === "3.cn" || host.endsWith(".3.cn")) return true;
  return false;
}

/* ---------------- 尾部 @昵称 截断 ---------------- */

/**
 * 允许出现「尾部 @昵称」的商品/短链 host。
 *
 * 转发文案常把短链与提及符粘在一起：`卫衣https://u.jd.com/mgj0y5t@Tom拍1件`。
 * 只在这几个平台的 host 上处理，避免误伤任意站点的合法 query。
 */
const SHOP_MENTION_HOSTS: ReadonlyArray<string> = [
  "u.jd.com",
  "3.cn",
  "tb.cn",
  "taobao.com",
  "tmall.com",
  "tmall.hk",
  "pinduoduo.com",
  "yangkeduo.com",
  "jd.com",
];

/** `@` 之后只允许昵称（可带 `?query` / `#hash`）；出现 `/`、`&`、`=` 等就说明是 URL 语法 */
const SHOP_MENTION_TAIL_RE = /^[A-Za-z0-9_.\-\u00b7\u30fb\u4e00-\u9fff]{1,32}(?:[?#].*)?$/;

/** 商品 ID 参数：只看 6 位以上纯数字，避免 `?x=a@b` 这类合法 query 被误截 */
const PRODUCT_ID_KEYS: ReadonlyArray<string> = ["id", "itemId", "item_id", "goods_id"];
const PRODUCT_ID_RE = /^\d{6,}$/;

/** ID 之后的 query 若是追踪参数，`@` 仍应按尾部提及截断（`&spm=...@Tom`） */
const QUERY_MENTION_KEYS: ReadonlyArray<string> = [
  "refer_share_channel",
  "refer_share_id",
  "refer_share_uid",
  "spm",
  "abbucket",
  "ns",
  "utparam",
  "from",
  "su",
  "scm",
];
const QUERY_MENTION_KEY_PREFIXES: ReadonlyArray<string> = ["refer_share_", "share_", "utm_"];
/** 追踪串常带 `_` / `.` / `-`；6 位以上的值才可能是被尾部 `@` 切断的追踪参数 */
const QUERY_MENTION_VALUE_RE = /[_.-]/;

/**
 * `@` 前的 query 是否「像提及前的追踪参数」。
 *
 * `item.htm?id=654321987&x=a@b` 的最后一项是短值 `x=a`，`@` 是合法 query 字符；
 * `item.htm?id=654321987@Tom` 的最后一项是商品 ID，`@` 仍是尾部提及；
 * `item.htm?id=...&spm=a1z10.3.c.w4002-1234.5@Tom` 的最后一项是被 `@` 切断的追踪串。
 */
function looksLikeQueryMention(prefix: URL): boolean {
  let lastKey = "";
  let lastValue = "";
  for (const [key, value] of prefix.searchParams) {
    lastKey = key;
    lastValue = value;
  }
  if (!lastKey) return false;
  const key = lastKey.toLowerCase();
  // `?goods_id=123456789@Tom`：`@` 直接跟在 ID 值后面，最后一项就是商品 ID
  if (
    PRODUCT_ID_KEYS.some((idKey) => idKey.toLowerCase() === key) &&
    PRODUCT_ID_RE.test(lastValue)
  ) {
    return true;
  }
  if (QUERY_MENTION_KEYS.includes(key)) return true;
  if (QUERY_MENTION_KEY_PREFIXES.some((prefixKey) => key.startsWith(prefixKey))) return true;
  return lastValue.length >= 6 && QUERY_MENTION_VALUE_RE.test(lastValue);
}

/** 京东主站商品直链 path：`/100012043978.html` */
const JD_ITEM_PATH_RE = /^\/\d{6,20}\.html\/?$/;

/** 京东活动页 path：`/mall/active/<6-64 位 ID>/...`（与 extractJdMaterialId / isJdLandingPage 同口径） */
const JD_ACTIVITY_PATH_RE = /^\/mall\/active\/[A-Za-z0-9_-]{6,64}\//i;

/** 短链 token path：`/mgj0y5t`、`/h.jQc8iSU`；排除 `item.htm(l)` 这类页面路径 */
const SHORT_TOKEN_PATH_RE = /^\/[A-Za-z0-9._-]{6,}\/?$/;

/**
 * 截掉商品/短链尾部的 `@` 与 `@昵称`，供渲染、淘系/拼多多入库解析、`stripTrackingParams` 共用。
 *
 * 背景：`@` 属于 URL 合法字符（userinfo 用），`https://u.jd.com/mgj0y5t@Tom`
 * 会被整条当成 URL，`/jump` 302 到带 `%40` 的错链。这里只处理白名单 host，
 * 且按 pathname/searchParams 结构判断：query 里必须有 6 位以上商品 ID，且 `@` 前的
 * 最后一项是 share/spm/abbucket 等追踪参数或含分隔符的长值；path 必须是京东商品直链、
 * 京东活动页（`/mall/active/<id>/...`）或短链 token。`item.jd.com/1.html?x=a@b`、
 * `item.htm?id=1&x=a@b` 这类合法 query 原样保留。
 *
 * 返回值必须是入参前缀：调用方会用 `raw.slice(result.length)` 把剩余文本还原进正文。
 */
export function stripShopMention(raw: string): string {
  if (!raw) return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  // userinfo 里的 `@` 是 URL 语法，不能当提及符
  if (url.username || url.password) return raw;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!SHOP_MENTION_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return raw;

  const at = raw.lastIndexOf("@");
  if (at <= 0) return raw;
  const before = raw.slice(0, at);
  const after = raw.slice(at + 1);
  if (after !== "" && !SHOP_MENTION_TAIL_RE.test(after)) return raw;

  let prefix: URL;
  try {
    prefix = new URL(before);
  } catch {
    return raw;
  }

  const queryIndex = raw.indexOf("?");
  const hashIndex = raw.indexOf("#");
  // `@` 落在 query 里：带商品 ID 且末项是追踪参数才是「链接 + 昵称」，否则是合法 query 字符
  const inQuery = queryIndex >= 0 && at > queryIndex && (hashIndex < 0 || at < hashIndex);
  if (inQuery) {
    const hasProductId = PRODUCT_ID_KEYS.some((key) =>
      PRODUCT_ID_RE.test(prefix.searchParams.get(key) ?? "")
    );
    if (!hasProductId || !looksLikeQueryMention(prefix)) return raw;
    return before;
  }

  const path = prefix.pathname;
  const is3cn = host === "3.cn" || host.endsWith(".3.cn");
  const isProHost = host === "pro.jd.com" || host === "pro.m.jd.com";
  const isTailLink =
    (is3cn && path.length > 1) ||
    JD_ITEM_PATH_RE.test(path) ||
    // pro(.m).jd.com/mall/active/<id>/... 活动页尾部 `@Tom` 同样按提及截断
    (isProHost && JD_ACTIVITY_PATH_RE.test(path)) ||
    // 排除 item.htm(l)：`item.taobao.com/item.htm@张三` 不是商品链接
    (SHORT_TOKEN_PATH_RE.test(path) && !/\.html?$/i.test(path));
  return isTailLink ? before : raw;
}

/**
 * linkcheck 用：跳过 u.jd.com / 3.cn / cjx8 详情页 / 未转链（仍带上游归因参数）的链接。
 * cjx8 已投诉详情页 /post/<id> 请求，人工「检测失效链接」也不应再探活它。
 */
export function shouldProbe(targetUrl: string): boolean {
  if (!targetUrl) return false;
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === "u.jd.com" || host.endsWith(".u.jd.com")) return false;
  if (host === "3.cn" || host.endsWith(".3.cn")) return false;
  if (host === "cjx8.com" || host.endsWith(".cjx8.com")) return false;
  if (isUpstreamAffiliateUrl(targetUrl)) return false;
  return true;
}

/* ---------------- 京东网关响应体提取（失败诊断用） ---------------- */

/** 顶层 key 只认这两个字面量：生产曾把 response 拼成 responce（s→c），多余 s 的 responsce 不算 */
const JD_GATEWAY_KEYS: ReadonlySet<string> = new Set([
  "jd_union_open_promotion_common_get_response",
  "jd_union_open_promotion_common_get_responce",
]);

export interface JdGatewayResult {
  /** 业务码，可能是字符串 "2001104" / "200" */
  code: string;
  /** 业务文案；内层是纯文本而非 JSON 时也能拿到 */
  message: string;
  /** 内层原始值（字符串化 JSON 或对象），供 clickURL 等下游复用 */
  raw: unknown;
}

/** 把内层值解析成 code/message；字符串不是合法 JSON 时当作原始 message，不抛异常 */
function parseJdResultValue(raw: unknown): { code: string; message: string } {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { code: "", message: raw };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const inner = parsed as Record<string, unknown>;
    return {
      code: String(inner.code ?? ""),
      message: String(inner.message ?? inner.msg ?? ""),
    };
  }
  return { code: "", message: typeof parsed === "string" ? parsed : "" };
}

/**
 * 从已解析的网关 payload 中鲁棒提取响应体，供 affiliate-check 的失败诊断使用。
 *
 * 兼容：顶层 `..._response` / `..._responce`（s→c 拼写）；内层 `getResult` / `result`
 * 字段漂移；内层值为字符串化 JSON 或对象。只做定位与提取，不做成功判定（成功仍由
 * parseClickUrl 递归找 clickURL 决定），不改任何全局状态。
 *
 * 找不到顶层响应体 key 返回 null；key 存在但内层字段缺失时返回空 code/message，
 * 让调用方打印「网关 code=…」而不是「无法识别响应」。
 */
export function extractJdGatewayResult(payload: unknown): JdGatewayResult | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const responseKey = Object.keys(record).find((key) => JD_GATEWAY_KEYS.has(key));
  if (!responseKey) return null;

  const body = record[responseKey];
  const bodyRecord =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  let raw: unknown = body;
  if (bodyRecord) {
    if (bodyRecord.getResult !== undefined) raw = bodyRecord.getResult;
    else if (bodyRecord.result !== undefined) raw = bodyRecord.result;
  }
  const { code, message } = parseJdResultValue(raw);
  return { code, message, raw };
}
