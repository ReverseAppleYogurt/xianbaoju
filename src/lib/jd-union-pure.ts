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
 * 必须精确到 /detail/<6-20位数字>.html，不能把 jingfen.jd.com/item/abc、
 * utm_medium=jingfen 等上游归因残留误判成可转链输入。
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
  return /^\/detail\/\d{6,20}\.html\/?$/i.test(url.pathname);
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
const SHOP_MENTION_TAIL_RE = /^[A-Za-z0-9_.\-\u4e00-\u9fff]{1,32}(?:[?#].*)?$/;

/** `@` 之前必须以 ID 参数或 base62 token 结尾，否则 `?x=a@b` 这类合法 query 会被误截 */
const SHOP_MENTION_HEAD_RE = /(?:[?&](?:id|itemId|item_id|goods_id)=\d+|[A-Za-z0-9]{6,})$/;

/** 3.cn 是路径型短链（`https://3.cn/abc-def`），没有固定 ID 形态，path 非空即可 */
const CN3_PATH_TAIL_RE = /\/[^/]+$/;

/**
 * 截掉商品/短链尾部的 `@` 与 `@昵称`，供渲染、淘系/拼多多入库解析、`stripTrackingParams` 共用。
 *
 * 背景：`@` 属于 URL 合法字符（userinfo 用），`https://u.jd.com/mgj0y5t@Tom`
 * 会被整条当成 URL，`/jump` 302 到带 `%40` 的错链。这里只处理白名单 host，
 * 且要求 `@` 前是 ID/token 形态、`@` 后是昵称形态，`item.jd.com/1.html?x=a@b`
 * 这类中间 `@` 原样保留。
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
  // 尾部裸 `@`（`https://u.jd.com/mgj0y5t@`）：`@` 本身是分隔符，直接丢掉
  if (after === "") return before;
  if (!SHOP_MENTION_TAIL_RE.test(after)) return raw;
  const tokenTail =
    SHOP_MENTION_HEAD_RE.test(before) ||
    ((host === "3.cn" || host.endsWith(".3.cn")) && CN3_PATH_TAIL_RE.test(before));
  if (!tokenTail) return raw;
  return before;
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
