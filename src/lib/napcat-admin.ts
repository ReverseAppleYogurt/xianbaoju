import fs from "node:fs";

/**
 * NapCat（QQ 机器人）后台状态与二维码：只读服务端模块。
 * 所有函数都不抛异常、不记录/返回 token 或文件路径；错误只回固定脱敏枚举。
 */

export const NAPCAT_QR_DEFAULT_PATH = "/app/napcat-cache/qrcode.png";
export const NAPCAT_QR_MAX_BYTES = 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ONEBOT_TIMEOUT_MS = 3000;

export function napcatQrPath(env: Record<string, string | undefined> = process.env): string {
  const raw = env.NAPCAT_QR_PATH;
  return typeof raw === "string" && raw.trim() ? raw.trim() : NAPCAT_QR_DEFAULT_PATH;
}

export type NapcatQrReadResult =
  | { ok: true; png: Buffer; mtimeMs: number }
  | { ok: false; reason: "missing" | "invalid" | "too_large" };

/** 同步读取二维码 PNG：先校验大小上限，再校验 PNG 8 字节签名；任何异常都降级为 missing。 */
export function readNapcatQr(filePath: string): NapcatQrReadResult {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, reason: "missing" };
    if (stat.size > NAPCAT_QR_MAX_BYTES) return { ok: false, reason: "too_large" };
    const png = fs.readFileSync(filePath);
    if (png.length > NAPCAT_QR_MAX_BYTES) return { ok: false, reason: "too_large" };
    if (png.length < PNG_SIGNATURE.length) return { ok: false, reason: "invalid" };
    if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, png, mtimeMs: stat.mtimeMs };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

export type OneBotStatusParseResult = { ok: boolean; online: boolean };
export type OneBotLoginInfoParseResult = { ok: boolean; userId: string; nickname: string };

/** 解析 OneBot HTTP `/get_status` 响应：只认 `{ status: "ok", data: { online: boolean } }`。 */
export function parseOneBotStatus(payload: unknown): OneBotStatusParseResult {
  if (!payload || typeof payload !== "object") return { ok: false, online: false };
  const envelope = payload as { status?: unknown; data?: unknown };
  if (envelope.status !== "ok") return { ok: false, online: false };
  if (!envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
    return { ok: false, online: false };
  }
  const online = (envelope.data as { online?: unknown }).online;
  return { ok: true, online: online === true };
}

function normalizeOnebotUserId(value: unknown): string {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : "";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    // QQ 号口径与 qq-notify 一致：5-12 位、非 0 开头。
    return /^[1-9]\d{4,11}$/.test(trimmed) ? trimmed : "";
  }
  return "";
}

function normalizeOnebotNickname(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 64).join("");
}

/** 解析 OneBot HTTP `/get_login_info` 响应：`user_id` 允许数字或字符串。 */
export function parseOneBotLoginInfo(payload: unknown): OneBotLoginInfoParseResult {
  if (!payload || typeof payload !== "object") {
    return { ok: false, userId: "", nickname: "" };
  }
  const envelope = payload as { status?: unknown; data?: unknown };
  if (envelope.status !== "ok") return { ok: false, userId: "", nickname: "" };
  if (!envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
    return { ok: false, userId: "", nickname: "" };
  }
  const data = envelope.data as { user_id?: unknown; nickname?: unknown };
  return {
    ok: true,
    userId: normalizeOnebotUserId(data.user_id),
    nickname: normalizeOnebotNickname(data.nickname),
  };
}

const ONEBOT_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "host.docker.internal"]);

/** 与 qq-notify 的 OneBot 口径一致：http 仅限本机/容器网关，拒绝 URL 内嵌凭据/query/hash。 */
function normalizeOnebotApiBase(raw: string): string | null {
  const value = raw.trim();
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
  if (url.protocol === "http:" && !ONEBOT_HTTP_HOSTS.has(hostname)) return null;
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

export type NapcatStatus = {
  configured: boolean;
  online: boolean;
  userId?: string;
  nickname?: string;
  checkedAt: string;
  error?: string;
};

export type NapcatStatusDeps = {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => Date | number;
};

type OnebotErrorCode = "onebot_timeout" | "onebot_unreachable";

type OnebotJsonResult = { ok: true; payload: unknown } | { ok: false; error: OnebotErrorCode };

function toIsoStamp(value: Date | number): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * 查询 NapCat 登录状态：GET /get_status，在线时再 GET /get_login_info。
 * token 只进 Authorization 请求头，绝不进入返回值、错误字符串或日志。
 */
export async function fetchNapcatStatus(deps: NapcatStatusDeps = {}): Promise<NapcatStatus> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const checkedAt = toIsoStamp(now());

  const base = normalizeOnebotApiBase(env.ONEBOT_API_BASE ?? "");
  if (!base) {
    return { configured: false, online: false, checkedAt, error: "onebot_not_configured" };
  }
  const token = (env.ONEBOT_TOKEN ?? "").trim();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const getJson = async (path: string): Promise<OnebotJsonResult> => {
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method: "GET",
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(ONEBOT_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false, error: "onebot_unreachable" };
      try {
        const payload: unknown = await res.json();
        return { ok: true, payload };
      } catch {
        return { ok: false, error: "onebot_unreachable" };
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      return {
        ok: false,
        error:
          name === "TimeoutError" || name === "AbortError"
            ? "onebot_timeout"
            : "onebot_unreachable",
      };
    }
  };

  const statusRes = await getJson("/get_status");
  if (!statusRes.ok) {
    return { configured: true, online: false, checkedAt, error: statusRes.error };
  }
  const status = parseOneBotStatus(statusRes.payload);
  if (!status.ok) {
    return { configured: true, online: false, checkedAt, error: "onebot_unreachable" };
  }
  if (!status.online) return { configured: true, online: false, checkedAt };

  const loginRes = await getJson("/get_login_info");
  if (!loginRes.ok) {
    return { configured: true, online: true, checkedAt, error: loginRes.error };
  }
  const info = parseOneBotLoginInfo(loginRes.payload);
  const result: NapcatStatus = { configured: true, online: true, checkedAt };
  if (info.ok) {
    if (info.userId) result.userId = info.userId;
    if (info.nickname) result.nickname = info.nickname;
  }
  return result;
}
