/**
 * Qmsg 酱 3.0 群消息：凭证只在服务端读取，任何日志都不能出现 key 或完整请求 URL。
 */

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
      error: err instanceof Error && err.name === "AbortError" ? "请求超时或已取消" : "发送异常",
    };
  }
}
