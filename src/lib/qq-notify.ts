/**
 * Qmsg 酱 3.0 群消息：凭证只在服务端读取，任何日志都不能出现 key 或完整请求 URL。
 */

/** Node 22 的 AbortSignal.timeout 超时 reason.name 是 TimeoutError，外部取消才是 AbortError */
function isAbortOrTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

export function resolveQmsgConfig(
  env: Record<string, string | undefined> = process.env
): { key: string; group: string; apiBase: string } | null {
  const key = (env.QMSG_KEY ?? "").trim();
  const group = (env.QMSG_GROUP ?? "").trim();
  const rawApiBase = (env.QMSG_API_BASE ?? "").trim() || "https://qmsg.zendee.cn";

  // 群号先用正则挡住空值、0 开头和超长串，避免把消息发到错误会话。
  if (!key || !/^[1-9]\d{4,11}$/.test(group)) return null;

  let url: URL;
  try {
    url = new URL(rawApiBase);
  } catch {
    return null;
  }

  // 明文 http 会让 key 在链路上被直接读到；用户名/密码和 query/hash 也会把凭证带进 URL。
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  if (url.search || url.hash) return null;
  // key 放在 URL 路径里，域名不设白名单等于允许把凭证 POST 到任意 https 主机。
  if (url.hostname !== "qmsg.zendee.cn" && !url.hostname.endsWith(".zendee.cn")) return null;

  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return { key, group, apiBase: `${url.origin}${path}` };
}

export function formatQmsgTitle(title: string): string {
  // Qmsg 明确拒收 URL、IPv4、连续长数字；标题里残留这些会被整条消息拒绝，不是截断就能救。
  const cleaned = String(title ?? "")
    .replace(/https?:\/\/[^\s<>"'）)]+/gi, " ")
    .replace(/\bwww\.[^\s<>"'）)]+/gi, " ")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, " ")
    .replace(/\d{6,}/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // 按码点截断，避免把代理对切成两个问号。
  return Array.from(cleaned).slice(0, 200).join("");
}

export async function sendQmsgGroup(
  message: string,
  cfg: { key: string; group: string; apiBase: string },
  signal?: AbortSignal
): Promise<{ ok: boolean; msgId?: number; error?: string }> {
  try {
    // apiBase 由 resolveQmsgConfig 校验；这里再挡一次，防止调用方绕过配置解析。
    const base = cfg.apiBase.replace(/\/+$/, "");
    if (!/^https:\/\//i.test(base)) return { ok: false, error: "apiBase 必须是 https" };

    // 外部 signal 用于调用方取消；无论哪种路径都套 10 秒上限，避免 cron 卡死。
    const timeout = AbortSignal.timeout(10_000);
    const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const endpoint = `${base}/v3/jsend/${encodeURIComponent(cfg.key)}`;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg: message, group: cfg.group }),
      signal: activeSignal,
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

    let payload: { success?: unknown; code?: unknown; data?: unknown } | null;
    try {
      payload = (await res.json()) as { success?: unknown; code?: unknown; data?: unknown } | null;
    } catch {
      return { ok: false, error: "响应不是 JSON" };
    }

    // Qmsg 的 HTTP 200 不代表发送成功，必须以 JSON.success 为准。
    if (!payload || payload.success !== true) {
      const code = typeof payload?.code === "number" ? payload.code : -1;
      return { ok: false, error: `Qmsg 返回失败（code=${code}）` };
    }

    const msgId = Number(payload.data);
    if (!Number.isFinite(msgId) || msgId <= 0) {
      return { ok: false, error: "Qmsg 返回缺少有效 msgId" };
    }
    return { ok: true, msgId };
  } catch (err) {
    // fetch 的错误对象可能带完整 URL（含 key），只返回固定脱敏文案。
    return {
      ok: false,
      error: isAbortOrTimeout(err) ? "请求超时或已取消" : "发送异常",
    };
  }
}

/** 最划算日报消息：与 Qmsg 共用标题清洗口径，Qmsg 禁 URL 故只能用于 Qmsg 通道。 */
export function buildDiscountMessage(title: string): string {
  const cleaned = formatQmsgTitle(title);
  return cleaned ? `线报局今日最划算：${cleaned}` : "";
}

/** 最划算日报 OneBot 标题上限（按码点计，避免截断代理对） */
export const DIGEST_TITLE_MAX_CHARS = 1000;

/**
 * 最划算日报 OneBot 消息：OneBot 允许标题含 URL/IPv4/长数字，因此不做 Qmsg 式剥离，
 * 并放宽到 1000 码点；末尾带可点击链接，优先站内推广跳转 /go/{linkId}，否则回落详情页 /p/{postId}。
 */
export function buildDiscountDigestMessage(
  title: string,
  siteUrl: string,
  linkId: number,
  postId: number
): string {
  const cleaned = String(title ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  const safeTitle =
    chars.length > DIGEST_TITLE_MAX_CHARS
      ? `${chars.slice(0, DIGEST_TITLE_MAX_CHARS).join("")}…`
      : cleaned;
  if (!safeTitle) return "";

  const rawSite = String(siteUrl ?? "").trim();
  // 与 buildLowPriceMessage 完全一致的站点校验：只做原样拼接，不做 URL 编码。
  if (!/^https?:\/\/[^\s/?#]+/i.test(rawSite) || /[\s\u0000-\u001f\u007f-\u009f?#]/.test(rawSite)) {
    return "";
  }
  const site = rawSite.replace(/\/+$/, "");
  if (!site) return "";

  const goId = Number(linkId);
  const detailId = Number(postId);
  const path =
    Number.isSafeInteger(goId) && goId > 0
      ? `/go/${goId}`
      : Number.isSafeInteger(detailId) && detailId > 0
        ? `/p/${detailId}`
        : "";
  if (!path) return "";

  return `线报局今日最划算：${safeTitle}\n${site}${path}`;
}

/**
 * OneBot v11 HTTP API：凭证只在服务端读取，日志不得出现 token 或完整 URL。
 * 最划算日报优先 Qmsg 3.0，Qmsg 不可用时回退 OneBot；最低价日报仍走原 OneBot 路径。
 */

/** 返回规范化后的 apiBase；不合法返回 null。http 仅允许本机/容器网关，其他域名必须 https。 */
function normalizeOnebotApiBase(raw: string): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const hostname = url.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!hostname || url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const localHosts = new Set(["localhost", "127.0.0.1", "::1", "host.docker.internal"]);
  if (url.protocol === "http:" && !localHosts.has(hostname)) return null;

  // 支持反向代理挂在子路径；去掉尾斜杠后由调用方拼 /send_group_msg。
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

export function resolveOnebotConfig(
  env: Record<string, string | undefined> = process.env
): { apiBase: string; token: string; groupId: string } | null {
  const groupId = (env.ONEBOT_GROUP_ID ?? "").trim();
  // 群号沿用 Qmsg 的口径：5–12 位、非 0 开头，避免把日报发错群。
  if (!/^[1-9]\d{4,11}$/.test(groupId)) return null;

  const apiBase = normalizeOnebotApiBase(
    (env.ONEBOT_API_BASE ?? "").trim() || "http://host.docker.internal:5700"
  );
  if (!apiBase) return null;

  // access_token 可为空；空串表示机器人未开启鉴权。
  const token = (env.ONEBOT_TOKEN ?? "").trim();
  return { apiBase, token, groupId };
}

/**
 * QQ 日报正文：链接必须是「已成功转链」的 post_links.id，生成站内 /go/{id}。
 * /go 会 302 到我方联盟推广链（带点击归因）；发 /p/{id} 只落详情页，群里点开不保证产生佣金。
 */
export function buildLowPriceMessage(title: string, siteUrl: string, linkId: number): string {
  const cleaned = String(title ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // 按码点截断，避免把 emoji 代理对切成乱码；截完再 trim 去掉边界空白。
  const safeTitle = Array.from(cleaned).slice(0, 200).join("").trim();
  if (!safeTitle) return "";

  const rawSite = String(siteUrl ?? "").trim();
  // 只做原样拼接，不做 encodeURIComponent：站点链接一旦被编码就会变成死链。
  if (!/^https?:\/\/[^\s/?#]+/i.test(rawSite) || /[\s\u0000-\u001f\u007f-\u009f?#]/.test(rawSite)) {
    return "";
  }
  const site = rawSite.replace(/\/+$/, "");
  const goId = Number(linkId);
  if (!site || !Number.isSafeInteger(goId) || goId <= 0) return "";

  return `线报局今日最低价：${safeTitle}\n${site}/go/${goId}`;
}

export type LowPriceDigestSource = "cron" | "manual";

/**
 * 最低价日报幂等键按触发源隔离：19:00 cron 与手动真发各占一条。
 * 否则部署验收的手动真发会吞掉当天定时任务，群里只收到验收那条。
 */
export function lowPriceDigestSentKey(date: string, source: LowPriceDigestSource = "cron"): string {
  return `low_price_digest:sent:${source}:${date}`;
}

export async function sendOnebotGroup(
  message: string,
  cfg: { apiBase: string; token: string; groupId: string },
  signal?: AbortSignal
): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  try {
    const base = normalizeOnebotApiBase(cfg.apiBase);
    if (!base) return { ok: false, error: "apiBase 不合法" };
    if (!/^[1-9]\d{4,11}$/.test(cfg.groupId)) return { ok: false, error: "群号不合法" };

    const timeout = AbortSignal.timeout(10_000);
    const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = String(cfg.token ?? "");
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${base}/send_group_msg`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        group_id: Number(cfg.groupId),
        message,
        auto_escape: true,
      }),
      signal: activeSignal,
    });
    // OneBot 的 HTTP 200 也不一定成功；status/retcode/message_id 必须逐项验。
    if (res.status !== 200) return { ok: false, error: `HTTP ${res.status}` };

    let payload: {
      status?: unknown;
      retcode?: unknown;
      data?: { message_id?: unknown } | null;
    } | null;
    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      return { ok: false, error: "响应不是 JSON" };
    }

    const retcode = typeof payload?.retcode === "number" ? payload.retcode : -1;
    if (!payload || payload.status !== "ok" || retcode !== 0) {
      return { ok: false, error: `OneBot 返回失败（retcode=${retcode}）` };
    }

    const messageId = payload.data?.message_id;
    if (typeof messageId !== "number" || !Number.isInteger(messageId) || messageId <= 0) {
      return { ok: false, error: "OneBot 返回缺少有效 message_id" };
    }
    return { ok: true, messageId };
  } catch (err) {
    // fetch 的错误对象可能带完整 URL 或 Authorization 头，只返回固定脱敏文案。
    return {
      ok: false,
      error: isAbortOrTimeout(err) ? "请求超时或已取消" : "发送异常",
    };
  }
}

/** 三平台热榜 TOP1 日报幂等键触发源：07:00 cron 与手动真发各占一条，互不吞并。 */
export type OfficialTopDigestSource = "cron" | "manual";

/**
 * 三平台热榜 TOP1 日报幂等键按触发源隔离：07:00 cron 与手动真发各占一条。
 * 否则部署验收的手动真发会吞掉当天定时任务，群里只收到验收那条。
 */
export function officialTopDigestSentKey(
  date: string,
  source: OfficialTopDigestSource = "cron"
): string {
  return `official_top_digest:sent:${source}:${date}`;
}

/** 三平台热榜 TOP1 日报候选：title/listName 必填，price/linkId/postId 决定价格行与链接行。 */
export type OfficialTopDigestItem = {
  title: string;
  price?: number | null;
  listName: string;
  linkId?: number | null;
  postId: number;
};

/** OneBot 文案标题上限与低价日报同口径：200 码点，超出补 …，不切碎代理对。 */
function cleanOfficialTopTitle(title: string): string {
  const cleaned = String(title ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 200).join("").trim();
}

/**
 * 剥离落库标题开头形如 `${listName}TOP${数字}｜` 的前缀，避免与文案行 `${listName}TOP1：` 双重前缀。
 * 用字符串前缀判断 listName（可含正则特殊字符），仅匹配头部的 `TOP\d+｜` 段；
 * 无该前缀、或前缀属于别的平台/榜单时保持原标题不变。
 */
function stripOfficialTopTitlePrefix(title: string, listName: string): string {
  const raw = String(title ?? "");
  const name = String(listName ?? "").trim();
  if (!name) return raw;
  const match = /^.*?TOP\d+｜/.exec(raw);
  return match && match[0].startsWith(name) ? raw.slice(match[0].length) : raw;
}

/** 站点校验口径与 buildLowPriceMessage/buildDiscountDigestMessage 完全一致。 */
function normalizeDigestSite(siteUrl: string): string {
  const rawSite = String(siteUrl ?? "").trim();
  if (!/^https?:\/\/[^\s/?#]+/i.test(rawSite) || /[\s\u0000-\u001f\u007f-\u009f?#]/.test(rawSite)) {
    return "";
  }
  return rawSite.replace(/\/+$/, "");
}

/** 单个候选的链接行：优先已成功转链的 /go/{linkId}，否则回落详情页 /p/{postId}。 */
function officialTopLinkPath(item: OfficialTopDigestItem): string {
  const goId = Number(item.linkId);
  const detailId = Number(item.postId);
  return Number.isSafeInteger(goId) && goId > 0
    ? `/go/${goId}`
    : Number.isSafeInteger(detailId) && detailId > 0
      ? `/p/${detailId}`
      : "";
}

/** 价格行后缀：仅接受有限正数，非法/缺省不追加。 */
function officialTopPriceSuffix(price: number | null | undefined): string {
  const value = Number(price);
  return Number.isFinite(value) && value > 0 ? ` ¥${value}` : "";
}

/**
 * 三平台热榜 TOP1 日报 OneBot 消息：首行总标题，其后每平台两行（标题+价格、链接行）。
 * OneBot 允许 URL/IPv4/长数字，标题不做 Qmsg 式剥离；链接只发 /go/{linkId} 或回落 /p/{postId}。
 * 站点非法或没有任何可用候选时返回 ""，由调用方跳过本次推送。
 */
export function buildOfficialTopDigestMessage(
  items: readonly OfficialTopDigestItem[],
  siteUrl: string
): string {
  const site = normalizeDigestSite(siteUrl);
  if (!site) return "";

  const lines: string[] = [];
  for (const item of items) {
    const listName = String(item?.listName ?? "").trim();
    const title = cleanOfficialTopTitle(stripOfficialTopTitlePrefix(item?.title ?? "", listName));
    const path = officialTopLinkPath(item);
    if (!title || !path) continue;
    lines.push(`${listName}TOP1：${title}${officialTopPriceSuffix(item?.price)}`);
    lines.push(`${site}${path}`);
  }
  if (lines.length === 0) return "";

  return `线报局三平台热榜TOP1：\n${lines.join("\n")}`;
}

/**
 * 三平台热榜 TOP1 日报 Qmsg 消息：Qmsg 禁 URL/IPv4/连续长数字，只能发清洗后的纯标题行，
 * 每平台一行（listName 前缀 + formatQmsgTitle 清洗后的标题）；全部为空返回 ""。
 */
export function buildOfficialTopQmsgMessage(items: readonly OfficialTopDigestItem[]): string {
  const lines: string[] = [];
  for (const item of items) {
    const listName = String(item?.listName ?? "").trim();
    const title = formatQmsgTitle(stripOfficialTopTitlePrefix(item?.title ?? "", listName));
    if (!title) continue;
    lines.push(`${listName}TOP1：${title}`);
  }
  if (lines.length === 0) return "";

  return `线报局三平台热榜TOP1：\n${lines.join("\n")}`;
}
